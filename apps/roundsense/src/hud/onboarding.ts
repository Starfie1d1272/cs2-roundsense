import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PLAYER_COMPONENTS, renderGsiCfg } from '@cs2-toolkit/gsi';

const execFileAsync = promisify(execFile);

export const CS2_APP_ID = '730';
export const CS2_EXECUTABLE_RELATIVE = join('game', 'bin', 'win64', 'cs2.exe');
export const CS2_CFG_RELATIVE = join('game', 'csgo', 'cfg');
const INSTALL_DIRECTORY_FALLBACKS = [
  'Counter-Strike Global Offensive',
  'Counter-Strike 2',
] as const;
const BACKUP_MANIFEST_PREFIX = 'gsi-backup-manifest';

export type RegistryReader = (key: string, valueName: string) => Promise<string | undefined>;

export interface Cs2Install {
  installPath: string;
  cfgDirectory: string;
  executablePath: string;
  source: 'PREFERRED' | 'APP_REGISTRY' | 'STEAM_MANIFEST' | 'STEAM_FALLBACK';
}

export type Cs2Discovery =
  | {
      status: 'FOUND';
      install: Cs2Install;
      checked: readonly string[];
      warnings: readonly string[];
    }
  | {
      status: 'NOT_FOUND';
      checked: readonly string[];
      warnings: readonly string[];
    };

export interface DiscoverCs2Options {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  preferredInstallPath?: string;
  /** When true, an invalid preferredInstallPath returns NOT_FOUND instead of falling back to auto-discovery. */
  strictPreferredPath?: boolean;
  extraSteamRoots?: readonly string[];
  registry?: RegistryReader;
}

export type GsiConfigInspection =
  | {
      status: 'READY';
      path: string;
      expectedSha256: string;
      otherGsiFiles: readonly string[];
      conflictingGsiFiles: readonly string[];
    }
  | {
      status: 'NEEDS_INSTALL';
      path: string;
      reason: 'MISSING' | 'CONTENT_MISMATCH';
      expectedSha256: string;
      actualSha256?: string;
      otherGsiFiles: readonly string[];
      conflictingGsiFiles: readonly string[];
    }
  | {
      status: 'NOT_FOUND';
      path: string;
      reason: 'CFG_DIRECTORY_MISSING';
      otherGsiFiles: readonly string[];
      conflictingGsiFiles: readonly string[];
    }
  | {
      status: 'ERROR';
      path: string;
      reason: string;
      otherGsiFiles: readonly string[];
      conflictingGsiFiles: readonly string[];
    };

export interface GsiInstallResult {
  status: 'READY';
  path: string;
  changed: boolean;
  backupPath?: string;
  sha256: string;
}

export type GsiRestoreResult =
  | { status: 'RESTORED'; path: string; mode: 'FROM_BACKUP' | 'REMOVED' }
  | { status: 'NO_ACTION'; path: string; reason: 'NO_MANIFEST' | 'ALREADY_MISSING' }
  | { status: 'REFUSED'; path: string; reason: 'EXTERNALLY_MODIFIED' | 'BACKUP_MISSING' };

export interface GsiConfigOptions {
  cfgDirectory: string;
  token: string;
  port?: number;
  backupDir?: string;
}

interface BackupManifest {
  cfgPath: string;
  installedSha256: string;
  hadPreviousFile: boolean;
  backupFileName?: string;
  createdAt: string;
}

export function gsiCfgFileName(): string {
  return 'gamestate_integration_roundsense.cfg';
}

export function renderHudGsiCfg(options: { token: string; port?: number }): string {
  return renderGsiCfg({
    name: 'RoundSense v.0.1',
    uri: `http://127.0.0.1:${options.port ?? 3001}/`,
    token: options.token,
    timeout: 1.1,
    buffer: 0.1,
    throttle: 0.2,
    heartbeat: 1,
    components: PLAYER_COMPONENTS,
  });
}

function uniquePaths(paths: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of paths) {
    if (!candidate) continue;
    const path = normalize(resolve(candidate));
    const key = process.platform === 'win32' ? path.toLocaleLowerCase('en-US') : path;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return result;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export type VdfValue = string | VdfObject;
export interface VdfObject {
  [key: string]: VdfValue;
}

/** Parses Valve KeyValues (VDF/ACF) into nested objects, handling quotes, escapes, and comments. */
export function parseVdf(input: string): VdfObject | null {
  let i = 0;
  const len = input.length;

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = input[i]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\ufeff') {
        i++;
      } else if (ch === '/' && input[i + 1] === '/') {
        i += 2;
        while (i < len && input[i] !== '\n') i++;
      } else {
        break;
      }
    }
  };

  const readToken = (): string | null => {
    skipWsAndComments();
    if (i >= len) return null;
    const ch = input[i]!;
    if (ch === '{' || ch === '}') return null;
    if (ch === '"') {
      i++;
      let out = '';
      while (i < len) {
        const c = input[i++]!;
        if (c === '"') return out;
        if (c === '\\') {
          if (i >= len) throw new Error('Unterminated escape in VDF');
          const esc = input[i++]!;
          out += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc;
        } else {
          out += c;
        }
      }
      throw new Error('Unterminated string in VDF');
    }
    let out = '';
    while (i < len) {
      const c = input[i]!;
      if (
        c === ' ' ||
        c === '\t' ||
        c === '\r' ||
        c === '\n' ||
        c === '{' ||
        c === '}' ||
        c === '"' ||
        (c === '/' && input[i + 1] === '/')
      ) {
        break;
      }
      out += c;
      i++;
    }
    return out;
  };

  const parseBlock = (expectClose: boolean): VdfObject => {
    const obj: VdfObject = Object.create(null);
    while (true) {
      skipWsAndComments();
      if (i >= len) {
        if (expectClose) throw new Error('Unexpected end of VDF block');
        return obj;
      }
      if (input[i] === '}') {
        if (!expectClose) throw new Error('Unexpected closing brace in VDF');
        i++;
        return obj;
      }
      const key = readToken();
      if (key === null) throw new Error('Expected key in VDF');
      skipWsAndComments();
      if (i < len && input[i] === '{') {
        i++;
        obj[key] = parseBlock(true);
      } else {
        const val = readToken();
        if (val === null) throw new Error(`Expected value for key "${key}"`);
        obj[key] = val;
      }
    }
  };

  try {
    return parseBlock(false);
  } catch {
    return null;
  }
}

function vdfField(obj: VdfObject, key: string): VdfValue | undefined {
  if (key in obj) return obj[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractLibraryPaths(vdfText: string, warnings: string[], sourceName: string): string[] {
  const root = parseVdf(vdfText);
  if (!root) {
    warnings.push(`${sourceName}: malformed VDF`);
    return [];
  }
  const folders = vdfField(root, 'libraryfolders');
  if (!folders || typeof folders !== 'object') return [];
  const paths: string[] = [];
  for (const [key, value] of Object.entries(folders)) {
    if (typeof value === 'object' && value !== null) {
      const p = vdfField(value, 'path');
      if (typeof p === 'string' && p.trim()) paths.push(p.trim());
    } else if (typeof value === 'string' && /^\d+$/.test(key) && value.trim()) {
      paths.push(value.trim());
    }
  }
  return paths;
}

function extractManifestInstallDir(
  acfText: string,
  warnings: string[],
  sourceName: string,
): string | null {
  const root = parseVdf(acfText);
  if (!root) {
    warnings.push(`${sourceName}: malformed ACF`);
    return null;
  }
  const appState = vdfField(root, 'AppState');
  if (!appState || typeof appState !== 'object') {
    warnings.push(`${sourceName}: missing AppState`);
    return null;
  }
  const appId = vdfField(appState, 'appid');
  if (typeof appId !== 'string' || appId.trim() !== CS2_APP_ID) {
    warnings.push(`${sourceName}: unexpected appid`);
    return null;
  }
  const installDir = vdfField(appState, 'installdir');
  if (
    typeof installDir !== 'string' ||
    !installDir.trim() ||
    installDir.includes('..') ||
    installDir.includes('/') ||
    installDir.includes('\\')
  ) {
    return null;
  }
  return installDir.trim();
}

export async function readWindowsRegistry(
  key: string,
  valueName: string,
): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  try {
    const { stdout } = await execFileAsync('reg', ['query', key, '/v', valueName], {
      windowsHide: true,
      encoding: 'utf8',
    });
    const line = stdout
      .split(/\r?\n/)
      .find((candidate) => candidate.includes(valueName) && candidate.includes('REG_'));
    return line?.replace(/^.*?REG_\w+\s+/, '').trim() || undefined;
  } catch {
    return undefined;
  }
}

async function validateInstall(
  installPath: string,
  source: Cs2Install['source'],
): Promise<Cs2Install | null> {
  const cfgDirectory = join(installPath, CS2_CFG_RELATIVE);
  const executablePath = join(installPath, CS2_EXECUTABLE_RELATIVE);
  if (!(await isDirectory(cfgDirectory)) || !(await isFile(executablePath))) return null;
  return { installPath, cfgDirectory, executablePath, source };
}

async function readTextIfPresent(path: string, warnings: string[]): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (!isMissing(error)) warnings.push(`${basename(path)}: ${(error as Error).message}`);
    return undefined;
  }
}

/**
 * Finds CS2 from verified Windows install evidence. Directory names are only
 * fallbacks; every result must contain both the cfg directory and cs2.exe.
 */
export async function discoverCs2(options: DiscoverCs2Options = {}): Promise<Cs2Discovery> {
  const env = options.env ?? process.env;
  const registry = options.registry ?? readWindowsRegistry;
  const checked: string[] = [];
  const warnings: string[] = [];

  if (options.preferredInstallPath) {
    const startPath = normalize(resolve(options.preferredInstallPath));
    // Walk up from cs2.exe, game/, csgo/, or cfg/ to locate the CS2 install root.
    let cursor = startPath;
    for (let depth = 0; depth < 5; depth++) {
      checked.push(cursor);
      const found = await validateInstall(cursor, 'PREFERRED');
      if (found)
        return { status: 'FOUND', install: found, checked: uniquePaths(checked), warnings };
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    if (options.strictPreferredPath) {
      return { status: 'NOT_FOUND', checked: uniquePaths(checked), warnings };
    }
  }

  const sourceRank: Record<Cs2Install['source'], number> = {
    PREFERRED: 4,
    APP_REGISTRY: 3,
    STEAM_MANIFEST: 2,
    STEAM_FALLBACK: 1,
  };
  const candidates = new Map<string, Cs2Install>();
  const recordCandidate = (install: Cs2Install | null) => {
    if (!install) return;
    const key = normalizedPathKey(install.installPath);
    const existing = candidates.get(key);
    if (!existing || sourceRank[install.source] > sourceRank[existing.source]) {
      candidates.set(key, install);
    }
  };

  const appRegistryKeys = [
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Steam App ${CS2_APP_ID}`,
    `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Steam App ${CS2_APP_ID}`,
  ];
  for (const key of appRegistryKeys) {
    const candidate = await registry(key, 'InstallLocation');
    if (!candidate) continue;
    const path = normalize(resolve(candidate));
    checked.push(path);
    recordCandidate(await validateInstall(path, 'APP_REGISTRY'));
  }

  const steamRegistryRoots = await Promise.all([
    registry('HKCU\\Software\\Valve\\Steam', 'SteamPath'),
    registry('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'),
  ]);
  const steamRoots = uniquePaths([
    ...(options.extraSteamRoots ?? []),
    ...steamRegistryRoots,
    env['PROGRAMFILES(X86)'] ? join(env['PROGRAMFILES(X86)'], 'Steam') : undefined,
    env.ProgramFiles ? join(env.ProgramFiles, 'Steam') : undefined,
  ]);

  for (const steamRoot of steamRoots) {
    const vdfCandidates = [
      join(steamRoot, 'steamapps', 'libraryfolders.vdf'),
      join(steamRoot, 'config', 'libraryfolders.vdf'),
    ];
    const vdfLibraryPaths: string[] = [];
    for (const vdfPath of vdfCandidates) {
      const vdfText = await readTextIfPresent(vdfPath, warnings);
      if (vdfText)
        vdfLibraryPaths.push(...extractLibraryPaths(vdfText, warnings, basename(vdfPath)));
    }
    const libraries = uniquePaths([steamRoot, ...vdfLibraryPaths]);
    for (const library of libraries) {
      const common = join(library, 'steamapps', 'common');
      const acfName = `appmanifest_${CS2_APP_ID}.acf`;
      const manifest = await readTextIfPresent(join(library, 'steamapps', acfName), warnings);
      const installDir = manifest ? extractManifestInstallDir(manifest, warnings, acfName) : null;
      if (installDir) {
        const candidate = normalize(join(common, installDir));
        checked.push(candidate);
        recordCandidate(await validateInstall(candidate, 'STEAM_MANIFEST'));
      }
      for (const fallback of INSTALL_DIRECTORY_FALLBACKS) {
        const candidate = normalize(join(common, fallback));
        checked.push(candidate);
        recordCandidate(await validateInstall(candidate, 'STEAM_FALLBACK'));
      }
    }
  }

  const foundInstalls = [...candidates.values()];
  const checkedPaths = uniquePaths(checked);
  if (foundInstalls.length === 1) {
    return { status: 'FOUND', install: foundInstalls[0]!, checked: checkedPaths, warnings };
  }
  if (foundInstalls.length > 1) {
    const authoritative = foundInstalls.filter((item) => item.source !== 'STEAM_FALLBACK');
    if (authoritative.length === 1) {
      return { status: 'FOUND', install: authoritative[0]!, checked: checkedPaths, warnings };
    }
    const ambiguous = authoritative.length > 0 ? authoritative : foundInstalls;
    warnings.push(
      `Multiple CS2 installations found (${ambiguous
        .map((item) => item.installPath)
        .join(', ')}); select the active installation path.`,
    );
  }

  return { status: 'NOT_FOUND', checked: checkedPaths, warnings };
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hasUtf8Bom(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

/**
 * Normalize non-semantic whitespace differences (e.g. legacy 2-space token
 * indent and 12-space component padding vs single-space @cs2-toolkit/gsi output).
 */
function normalizeGsiCfgWhitespace(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim().replace(/"\s+"/g, '" "'))
    .filter((line) => line.length > 0)
    .join('\n');
}

async function listOtherGsiFiles(cfgDirectory: string): Promise<string[]> {
  try {
    const entries = await readdir(cfgDirectory);
    const ownName = gsiCfgFileName().toLowerCase();
    return entries
      .filter((name) => {
        const lower = name.toLowerCase();
        return (
          lower.startsWith('gamestate_integration_') && lower.endsWith('.cfg') && lower !== ownName
        );
      })
      .sort();
  } catch {
    return [];
  }
}

async function findConflictingGsiFiles(
  cfgDirectory: string,
  otherFiles: readonly string[],
  port: number,
): Promise<string[]> {
  const conflicts: string[] = [];
  for (const name of otherFiles) {
    try {
      const text = await readFile(join(cfgDirectory, name), 'utf8');
      const match = /"uri"\s+"([^"]+)"/i.exec(text);
      if (!match?.[1]) continue;
      const uri = new URL(match[1]);
      const host = uri.hostname.toLowerCase();
      const targetPort = uri.port ? Number(uri.port) : uri.protocol === 'https:' ? 443 : 80;
      if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && targetPort === port) {
        conflicts.push(name);
      }
    } catch {
      // ignore unreadable or malformed third-party cfg files
    }
  }
  return conflicts;
}

function normalizedPathKey(cfgPath: string): string {
  return normalize(cfgPath).replace(/\\/g, '/').toLowerCase();
}

function pathHashFor(cfgPath: string): string {
  return sha256(normalizedPathKey(cfgPath)).slice(0, 12);
}

function manifestFileNameFor(cfgPath: string): string {
  return `${BACKUP_MANIFEST_PREFIX}.${pathHashFor(cfgPath)}.json`;
}

type ManifestReadResult =
  | { status: 'MISSING' }
  | { status: 'CORRUPT'; manifestPath: string }
  | { status: 'VALID'; manifest: BackupManifest };

async function readManifestState(
  backupDir?: string,
  cfgPath?: string,
): Promise<ManifestReadResult> {
  if (!backupDir || !cfgPath) return { status: 'MISSING' };
  const manifestPath = join(backupDir, manifestFileNameFor(cfgPath));
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return { status: 'MISSING' };
    return { status: 'CORRUPT', manifestPath };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<BackupManifest>;
    if (
      typeof parsed.cfgPath !== 'string' ||
      typeof parsed.installedSha256 !== 'string' ||
      typeof parsed.hadPreviousFile !== 'boolean'
    ) {
      return { status: 'CORRUPT', manifestPath };
    }
    return { status: 'VALID', manifest: parsed as BackupManifest };
  } catch {
    return { status: 'CORRUPT', manifestPath };
  }
}

async function readManifest(backupDir?: string, cfgPath?: string): Promise<BackupManifest | null> {
  const state = await readManifestState(backupDir, cfgPath);
  return state.status === 'VALID' ? state.manifest : null;
}

/** Keeps an unparseable manifest on disk before it is replaced by a rebuilt record. */
async function preserveCorruptManifest(
  manifestPath: string,
  stamp: string,
  suffix: string,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const name = `${manifestPath}.corrupt-${stamp}-${suffix}${attempt ? `-${attempt}` : ''}`;
    try {
      await copyFile(manifestPath, name, fsConstants.COPYFILE_EXCL);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code !== 'EEXIST') throw error;
    }
  }
}

async function writeManifest(backupDir: string, manifest: BackupManifest): Promise<void> {
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  const target = join(backupDir, manifestFileNameFor(manifest.cfgPath));
  const temp = `${target}.tmp`;
  await writeFile(temp, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  await rename(temp, target);
}

/**
 * Rebuilds a trusted manifest from the current cfg hash plus any backup that
 * already exists on disk. Current generated content is never promoted to an
 * "original", so restore ownership stays traceable to recorded backups.
 */
async function rebuildManifest(
  backupDir: string,
  cfgPath: string,
  installedSha256: string,
  createdAt: string,
): Promise<BackupManifest> {
  const originalName = `${pathHashFor(cfgPath)}.original.cfg`;
  const hasOriginal = await isFile(join(backupDir, originalName));
  const manifest: BackupManifest = {
    cfgPath,
    installedSha256,
    hadPreviousFile: hasOriginal,
    backupFileName: hasOriginal ? originalName : undefined,
    createdAt,
  };
  await writeManifest(backupDir, manifest);
  return manifest;
}

export async function inspectGsiConfig(options: GsiConfigOptions): Promise<GsiConfigInspection> {
  const path = join(options.cfgDirectory, gsiCfgFileName());
  if (!(await isDirectory(options.cfgDirectory))) {
    return {
      status: 'NOT_FOUND',
      path,
      reason: 'CFG_DIRECTORY_MISSING',
      otherGsiFiles: [],
      conflictingGsiFiles: [],
    };
  }
  const otherGsiFiles = await listOtherGsiFiles(options.cfgDirectory);
  const conflictingGsiFiles = await findConflictingGsiFiles(
    options.cfgDirectory,
    otherGsiFiles,
    options.port ?? 3001,
  );
  const expected = renderHudGsiCfg(options);
  const expectedSha256 = sha256(expected);
  try {
    const actual = await readFile(path);
    if (
      !hasUtf8Bom(actual) &&
      (actual.equals(Buffer.from(expected, 'utf8')) ||
        normalizeGsiCfgWhitespace(actual.toString('utf8')) === normalizeGsiCfgWhitespace(expected))
    )
      return { status: 'READY', path, expectedSha256, otherGsiFiles, conflictingGsiFiles };
    return {
      status: 'NEEDS_INSTALL',
      path,
      reason: 'CONTENT_MISMATCH',
      expectedSha256,
      actualSha256: sha256(actual),
      otherGsiFiles,
      conflictingGsiFiles,
    };
  } catch (error) {
    if (isMissing(error))
      return {
        status: 'NEEDS_INSTALL',
        path,
        reason: 'MISSING',
        expectedSha256,
        otherGsiFiles,
        conflictingGsiFiles,
      };
    return {
      status: 'ERROR',
      path,
      reason: (error as Error).message,
      otherGsiFiles,
      conflictingGsiFiles,
    };
  }
}

/**
 * Installs only RoundSense's own cfg (UTF-8 without BOM, atomic rename).
 * When backupDir is provided, preserves the pre-RoundSense file once in
 * backupDir without creating duplicate backups on reinstall.
 */
export async function installGsiConfig(
  options: GsiConfigOptions & { now?: () => Date; tempSuffix?: () => string },
): Promise<GsiInstallResult> {
  await access(options.cfgDirectory, fsConstants.W_OK);
  const inspection = await inspectGsiConfig(options);
  if (inspection.status === 'NOT_FOUND' || inspection.status === 'ERROR') {
    throw new Error(inspection.reason);
  }

  const now = options.now?.() ?? new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const suffix = options.tempSuffix?.() ?? randomBytes(6).toString('hex');
  const path = inspection.path;
  const manifestState = await readManifestState(options.backupDir, path);

  if (inspection.status === 'READY') {
    if (options.backupDir && manifestState.status === 'CORRUPT') {
      await preserveCorruptManifest(manifestState.manifestPath, stamp, suffix);
      await rebuildManifest(options.backupDir, path, inspection.expectedSha256, now.toISOString());
    }
    return {
      status: 'READY',
      path: inspection.path,
      changed: false,
      sha256: inspection.expectedSha256,
    };
  }

  const expected = renderHudGsiCfg(options);
  const expectedSha256 = sha256(expected);
  const temporary = join(dirname(path), `.${gsiCfgFileName()}.${suffix}.tmp`);
  let backupPath: string | undefined;

  const existingManifest = manifestState.status === 'VALID' ? manifestState.manifest : null;
  const pathKey = normalizedPathKey(path);
  let nextManifest: BackupManifest | null = null;

  if (options.backupDir) {
    await mkdir(options.backupDir, { recursive: true, mode: 0o700 });
    const hash = pathHashFor(path);
    if (manifestState.status === 'CORRUPT') {
      await preserveCorruptManifest(manifestState.manifestPath, stamp, suffix);
      if (inspection.reason === 'CONTENT_MISMATCH') {
        await copyFile(path, join(options.backupDir, `${hash}.pre-repair.cfg`));
      }
      nextManifest = await rebuildManifest(
        options.backupDir,
        path,
        expectedSha256,
        now.toISOString(),
      );
      backupPath =
        nextManifest.hadPreviousFile && nextManifest.backupFileName
          ? join(options.backupDir, nextManifest.backupFileName)
          : undefined;
    } else {
      const hasOriginalBackup =
        existingManifest !== null &&
        normalizedPathKey(existingManifest.cfgPath) === pathKey &&
        (existingManifest.hadPreviousFile
          ? Boolean(
              existingManifest.backupFileName &&
              (await isFile(join(options.backupDir, existingManifest.backupFileName))),
            )
          : true);

      if (hasOriginalBackup && existingManifest) {
        if (inspection.reason === 'CONTENT_MISMATCH') {
          const preRepair = join(options.backupDir, `${hash}.pre-repair.cfg`);
          await copyFile(path, preRepair);
        }
        backupPath = existingManifest.backupFileName
          ? join(options.backupDir, existingManifest.backupFileName)
          : undefined;
        nextManifest = { ...existingManifest, cfgPath: path, installedSha256: expectedSha256 };
      } else if (inspection.reason === 'CONTENT_MISMATCH') {
        const backupFileName = `${hash}.original.cfg`;
        backupPath = join(options.backupDir, backupFileName);
        await copyFile(path, backupPath);
        nextManifest = {
          cfgPath: path,
          installedSha256: expectedSha256,
          hadPreviousFile: true,
          backupFileName,
          createdAt: now.toISOString(),
        };
      } else {
        nextManifest = {
          cfgPath: path,
          installedSha256: expectedSha256,
          hadPreviousFile: false,
          createdAt: now.toISOString(),
        };
      }
    }
  } else if (inspection.reason === 'CONTENT_MISMATCH') {
    backupPath = `${path}.backup-${stamp}`;
    await copyFile(path, backupPath, fsConstants.COPYFILE_EXCL);
  }

  // Persist backup metadata before mutating the game's cfg so recovery info is never lost.
  if (options.backupDir && nextManifest) {
    await writeManifest(options.backupDir, nextManifest);
  }

  try {
    await writeFile(temporary, Buffer.from(expected, 'utf8'), {
      flag: 'wx',
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    status: 'READY',
    path,
    changed: true,
    backupPath,
    sha256: expectedSha256,
  };
}

/**
 * Restores the pre-RoundSense cfg or removes the RoundSense-created cfg.
 * Refuses to overwrite if the file was modified externally after installation.
 */
export async function restoreGsiConfig(
  options: Pick<GsiConfigOptions, 'cfgDirectory' | 'backupDir'>,
): Promise<GsiRestoreResult> {
  const path = join(options.cfgDirectory, gsiCfgFileName());
  const manifest = await readManifest(options.backupDir, path);
  if (
    !manifest ||
    !options.backupDir ||
    normalizedPathKey(manifest.cfgPath) !== normalizedPathKey(path)
  ) {
    return { status: 'NO_ACTION', path, reason: 'NO_MANIFEST' };
  }
  const removeManifests = () =>
    rm(join(options.backupDir!, manifestFileNameFor(path)), { force: true });

  let currentContent: Buffer | null = null;
  try {
    currentContent = await readFile(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  if (currentContent === null) {
    if (!manifest.hadPreviousFile) {
      await removeManifests();
      return { status: 'NO_ACTION', path, reason: 'ALREADY_MISSING' };
    }
  } else if (sha256(currentContent) !== manifest.installedSha256) {
    return { status: 'REFUSED', path, reason: 'EXTERNALLY_MODIFIED' };
  }

  if (manifest.hadPreviousFile) {
    if (!manifest.backupFileName) {
      return { status: 'REFUSED', path, reason: 'BACKUP_MISSING' };
    }
    const backupFullPath = join(options.backupDir, manifest.backupFileName);
    if (!(await isFile(backupFullPath))) {
      return { status: 'REFUSED', path, reason: 'BACKUP_MISSING' };
    }
    const suffix = randomBytes(6).toString('hex');
    const temporary = join(dirname(path), `.${gsiCfgFileName()}.${suffix}.tmp`);
    try {
      await copyFile(backupFullPath, temporary, fsConstants.COPYFILE_EXCL);
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    await rm(backupFullPath, { force: true });
    await removeManifests();
    return { status: 'RESTORED', path, mode: 'FROM_BACKUP' };
  }

  await rm(path, { force: true });
  await removeManifests();
  return { status: 'RESTORED', path, mode: 'REMOVED' };
}

export async function canRestoreGsiConfig(
  options: Pick<GsiConfigOptions, 'cfgDirectory' | 'backupDir'>,
): Promise<boolean> {
  const path = join(options.cfgDirectory, gsiCfgFileName());
  const manifest = await readManifest(options.backupDir, path);
  return manifest !== null && normalizedPathKey(manifest.cfgPath) === normalizedPathKey(path);
}
