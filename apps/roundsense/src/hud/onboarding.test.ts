import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canRestoreGsiConfig,
  gsiCfgFileName,
  CS2_CFG_RELATIVE,
  CS2_EXECUTABLE_RELATIVE,
  discoverCs2,
  inspectGsiConfig,
  installGsiConfig,
  parseVdf,
  renderHudGsiCfg,
  restoreGsiConfig,
} from './onboarding.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'roundsense-onboarding-'));
  tempDirs.push(dir);
  return dir;
}

async function createFakeCs2Install(
  root: string,
): Promise<{ installPath: string; cfgDirectory: string }> {
  const cfgDirectory = join(root, CS2_CFG_RELATIVE);
  const exePath = join(root, CS2_EXECUTABLE_RELATIVE);
  await mkdir(cfgDirectory, { recursive: true });
  await mkdir(join(root, 'game', 'bin', 'win64'), { recursive: true });
  await writeFile(exePath, 'stub', 'utf8');
  return { installPath: root, cfgDirectory };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('CS2 Steam discovery', () => {
  it('discovers CS2 from Steam libraryfolders.vdf and appmanifest_730.acf', async () => {
    const root = await makeTempDir();
    const steamMain = join(root, 'Steam');
    const steamLib = join(root, 'SteamLibrary');
    const cs2Root = join(steamLib, 'steamapps', 'common', 'Counter-Strike Global Offensive');
    await mkdir(join(steamMain, 'steamapps'), { recursive: true });
    await mkdir(join(steamLib, 'steamapps'), { recursive: true });
    await createFakeCs2Install(cs2Root);

    await writeFile(
      join(steamMain, 'steamapps', 'libraryfolders.vdf'),
      `"libraryfolders" { "0" { "path" "${steamMain.replace(/\\/g, '\\\\')}" } "1" { "path" "${steamLib.replace(/\\/g, '\\\\')}" } }`,
      'utf8',
    );
    await writeFile(
      join(steamLib, 'steamapps', 'appmanifest_730.acf'),
      `"AppState" { "appid" "730" "installdir" "Counter-Strike Global Offensive" }`,
      'utf8',
    );

    const found = await discoverCs2({
      extraSteamRoots: [steamMain],
      env: {},
      registry: async () => undefined,
    });
    expect(found.status).toBe('FOUND');
    if (found.status === 'FOUND') {
      expect(found.install.source).toBe('STEAM_MANIFEST');
      expect(found.install.installPath).toBe(cs2Root);
      expect(found.install.cfgDirectory).toBe(join(cs2Root, CS2_CFG_RELATIVE));
    }
  });

  it('prefers explicit user-selected install path over registry/Steam', async () => {
    const root = await makeTempDir();
    const preferred = join(root, 'CustomCS2');
    await createFakeCs2Install(preferred);

    const found = await discoverCs2({
      preferredInstallPath: preferred,
      env: {},
      registry: async () => undefined,
    });
    expect(found.status).toBe('FOUND');
    if (found.status === 'FOUND') {
      expect(found.install.source).toBe('PREFERRED');
      expect(found.install.installPath).toBe(preferred);
    }
  });

  it('returns NOT_FOUND when cs2.exe or cfg directory is missing', async () => {
    const root = await makeTempDir();
    const incomplete = join(root, 'IncompleteCS2');
    await mkdir(join(incomplete, CS2_CFG_RELATIVE), { recursive: true });

    const found = await discoverCs2({
      preferredInstallPath: incomplete,
      env: {},
      registry: async () => undefined,
    });
    expect(found.status).toBe('NOT_FOUND');
  });

  it('does not silently fall back to another Steam install when strictPreferredPath is true', async () => {
    const root = await makeTempDir();
    const steamMain = join(root, 'Steam');
    const steamCs2 = join(steamMain, 'steamapps', 'common', 'Counter-Strike Global Offensive');
    await createFakeCs2Install(steamCs2);
    const invalidExplicit = join(root, 'WrongFolder');
    await mkdir(invalidExplicit, { recursive: true });

    const strictResult = await discoverCs2({
      preferredInstallPath: invalidExplicit,
      strictPreferredPath: true,
      extraSteamRoots: [steamMain],
      env: {},
      registry: async () => undefined,
    });
    expect(strictResult.status).toBe('NOT_FOUND');
    expect(strictResult.checked).toContain(invalidExplicit);
    expect(strictResult.checked).not.toContain(steamCs2);

    const autoResult = await discoverCs2({
      preferredInstallPath: invalidExplicit,
      strictPreferredPath: false,
      extraSteamRoots: [steamMain],
      env: {},
      registry: async () => undefined,
    });
    expect(autoResult.status).toBe('FOUND');
  });

  it('resolves CS2 install root upward from cs2.exe or nested cfg directory', async () => {
    const root = await makeTempDir();
    const cs2Root = join(root, 'MyCS2');
    const { cfgDirectory } = await createFakeCs2Install(cs2Root);
    const exePath = join(cs2Root, CS2_EXECUTABLE_RELATIVE);

    const fromExe = await discoverCs2({
      preferredInstallPath: exePath,
      strictPreferredPath: true,
      env: {},
      registry: async () => undefined,
    });
    expect(fromExe.status).toBe('FOUND');
    if (fromExe.status === 'FOUND') expect(fromExe.install.installPath).toBe(cs2Root);

    const fromCfg = await discoverCs2({
      preferredInstallPath: cfgDirectory,
      strictPreferredPath: true,
      env: {},
      registry: async () => undefined,
    });
    expect(fromCfg.status).toBe('FOUND');
    if (fromCfg.status === 'FOUND') expect(fromCfg.install.installPath).toBe(cs2Root);
  });

  it('treats legacy 2-space/12-space formatted RoundSense CFG as READY without unnecessary reinstall', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const legacyCfg = [
      '"RoundSense v.0.1"',
      '{',
      '  "uri" "http://127.0.0.1:3001/"',
      '  "timeout" "1.1"',
      '  "buffer" "0.1"',
      '  "throttle" "0.2"',
      '  "heartbeat" "1.0"',
      '  "auth"',
      '  {',
      '  "token" "tok-legacy"',
      '  }',
      '  "output"',
      '  {',
      '  "precision_time" "3"',
      '  "precision_position" "1"',
      '  "precision_vector" "3"',
      '  }',
      '  "data"',
      '  {',
      '    "provider"            "1"',
      '    "map"            "1"',
      '    "map_round_wins"            "1"',
      '    "round"            "1"',
      '    "player_id"            "1"',
      '    "player_state"            "1"',
      '    "player_weapons"            "1"',
      '    "player_match_stats"            "1"',
      '  }',
      '}',
      '',
    ].join('\n');
    await writeFile(join(cfgDirectory, gsiCfgFileName()), legacyCfg, 'utf8');

    const inspection = await inspectGsiConfig({ cfgDirectory, token: 'tok-legacy', port: 3001 });
    expect(inspection.status).toBe('READY');
  });

  it('flags only same-port third-party GSI configs as conflicts while ignoring different ports', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    await writeFile(
      join(cfgDirectory, 'gamestate_integration_mizar.cfg'),
      '"Mizar" { "uri" "http://127.0.0.1:3000/gsi" }',
      'utf8',
    );
    await writeFile(
      join(cfgDirectory, 'gamestate_integration_old_rs.cfg'),
      '"OldRS" { "uri" "http://127.0.0.1:3001/" }',
      'utf8',
    );

    const inspection = await inspectGsiConfig({ cfgDirectory, token: 'tok', port: 3001 });
    expect(inspection.otherGsiFiles).toEqual([
      'gamestate_integration_mizar.cfg',
      'gamestate_integration_old_rs.cfg',
    ]);
    expect(inspection.conflictingGsiFiles).toEqual(['gamestate_integration_old_rs.cfg']);
  });

  it('parses nested KeyValues with comments, quotes, escapes, and rejects malformed VDF', () => {
    const parsed = parseVdf(
      [
        '// Steam library list',
        '"libraryfolders"',
        '{',
        '  "0" // primary',
        '  {',
        '    "path" "C:\\\\Steam\\\\Main"',
        '    "apps" { "730" "123" }',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      libraryfolders: {
        '0': { path: 'C:\\Steam\\Main', apps: { '730': '123' } },
      },
    });
    expect(parseVdf(String.raw`"path" "C:\Games\Odd"`)).toEqual({ path: String.raw`C:\Games\Odd` });
    expect(parseVdf('"unclosed { "a" "b"')).toBeNull();
    expect(parseVdf('"a" { "b" "c" ')).toBeNull();
  });

  it('supports legacy config/libraryfolders.vdf and skips corrupted VDF/ACF files', async () => {
    const root = await makeTempDir();
    const brokenSteam = join(root, 'BrokenSteam');
    const legacySteam = join(root, 'LegacySteam');
    const lib2 = join(root, 'D_Library');
    const cs2Root = join(lib2, 'steamapps', 'common', 'Counter-Strike Global Offensive');
    await mkdir(join(brokenSteam, 'steamapps'), { recursive: true });
    await mkdir(join(legacySteam, 'config'), { recursive: true });
    await mkdir(join(lib2, 'steamapps'), { recursive: true });
    await createFakeCs2Install(cs2Root);

    await writeFile(
      join(brokenSteam, 'steamapps', 'libraryfolders.vdf'),
      '"libraryfolders" { "0" { "path" "unterminated',
      'utf8',
    );
    await writeFile(
      join(legacySteam, 'config', 'libraryfolders.vdf'),
      [
        '"LibraryFolders"',
        '{',
        '  "TimeNextStatsReport" "1610000000"',
        `  "1" "${lib2.replace(/\\/g, '\\\\')}"`,
        '}',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(lib2, 'steamapps', 'appmanifest_730.acf'),
      '"AppState" { "appid" "730" "installdir" "Counter-Strike Global Offensive" }',
      'utf8',
    );

    const found = await discoverCs2({
      extraSteamRoots: [brokenSteam, legacySteam],
      env: {},
      registry: async () => undefined,
    });
    expect(found.status).toBe('FOUND');
    if (found.status === 'FOUND') {
      expect(found.install.source).toBe('STEAM_MANIFEST');
      expect(found.install.installPath).toBe(cs2Root);
    }
    expect(found.warnings.some((w) => w.includes('malformed VDF'))).toBe(true);
  });

  it('returns NOT_FOUND when multiple indistinguishable CS2 installations exist', async () => {
    const root = await makeTempDir();
    const steamMain = join(root, 'Steam');
    const libA = join(root, 'LibA');
    const libB = join(root, 'LibB');
    const cs2A = join(libA, 'steamapps', 'common', 'Counter-Strike Global Offensive');
    const cs2B = join(libB, 'steamapps', 'common', 'Counter-Strike Global Offensive');
    await mkdir(join(steamMain, 'steamapps'), { recursive: true });
    await mkdir(join(libA, 'steamapps'), { recursive: true });
    await mkdir(join(libB, 'steamapps'), { recursive: true });
    await createFakeCs2Install(cs2A);
    await createFakeCs2Install(cs2B);

    await writeFile(
      join(steamMain, 'steamapps', 'libraryfolders.vdf'),
      `"libraryfolders" { "0" { "path" "${libA.replace(/\\/g, '\\\\')}" } "1" { "path" "${libB.replace(/\\/g, '\\\\')}" } }`,
      'utf8',
    );
    const acf = '"AppState" { "appid" "730" "installdir" "Counter-Strike Global Offensive" }';
    await writeFile(join(libA, 'steamapps', 'appmanifest_730.acf'), acf, 'utf8');
    await writeFile(join(libB, 'steamapps', 'appmanifest_730.acf'), acf, 'utf8');

    const res = await discoverCs2({
      extraSteamRoots: [steamMain],
      env: {},
      registry: async () => undefined,
    });
    expect(res.status).toBe('NOT_FOUND');
    expect(res.warnings.some((w) => w.includes('Multiple CS2'))).toBe(true);
  });
});

describe('GSI config inspection, install, backup, and restore', () => {
  it('installs freshly, stays idempotent, lists other GSI files, and removes cleanly on restore', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    await writeFile(join(cfgDirectory, 'gamestate_integration_mizar.cfg'), '"Mizar" {}', 'utf8');

    const before = await inspectGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    expect(before.status).toBe('NEEDS_INSTALL');
    expect(before.otherGsiFiles).toEqual(['gamestate_integration_mizar.cfg']);

    const first = await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    expect(first.changed).toBe(true);
    expect(first.backupPath).toBeUndefined();

    const written = await readFile(join(cfgDirectory, gsiCfgFileName()), 'utf8');
    expect(written).toBe(renderHudGsiCfg({ token: 'tok-1', port: 3001 }));
    expect(written.startsWith('\uFEFF')).toBe(false);

    const second = await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    expect(second.changed).toBe(false);

    expect(await canRestoreGsiConfig({ cfgDirectory, backupDir })).toBe(true);
    const restored = await restoreGsiConfig({ cfgDirectory, backupDir });
    expect(restored).toEqual({
      status: 'RESTORED',
      path: join(cfgDirectory, gsiCfgFileName()),
      mode: 'REMOVED',
    });

    const after = await inspectGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    expect(after.status).toBe('NEEDS_INSTALL');
    expect(after.otherGsiFiles).toEqual(['gamestate_integration_mizar.cfg']);
  });

  it('backs up existing file once without creating duplicate backups on reinstall, and restores original', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());
    await writeFile(cfgPath, '"Legacy" { "uri" "http://127.0.0.1:9999" }\n', 'utf8');

    const first = await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    expect(first.changed).toBe(true);
    expect(first.backupPath).toBeDefined();

    // Reinstall with a rotated token: must NOT create a second backup file
    const second = await installGsiConfig({ cfgDirectory, token: 'tok-2', port: 3001, backupDir });
    expect(second.changed).toBe(true);
    expect(second.backupPath).toBe(first.backupPath);

    const allBackups = await readdir(backupDir);
    const originalEntries = allBackups.filter((f) => f.endsWith('.original.cfg'));
    const preRepairEntries = allBackups.filter((f) => f.endsWith('.pre-repair.cfg'));
    expect(originalEntries).toHaveLength(1);
    expect(preRepairEntries).toHaveLength(0);

    const restored = await restoreGsiConfig({ cfgDirectory, backupDir });
    expect(restored).toEqual({ status: 'RESTORED', path: cfgPath, mode: 'FROM_BACKUP' });
    expect(await readFile(cfgPath, 'utf8')).toBe('"Legacy" { "uri" "http://127.0.0.1:9999" }\n');
  });

  it('refuses to restore if the user manually modified the cfg after installation', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());

    await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    await writeFile(cfgPath, '"UserEdited" {}\n', 'utf8');

    const restored = await restoreGsiConfig({ cfgDirectory, backupDir });
    expect(restored).toEqual({
      status: 'REFUSED',
      path: cfgPath,
      reason: 'EXTERNALLY_MODIFIED',
    });
    expect(await readFile(cfgPath, 'utf8')).toBe('"UserEdited" {}\n');
  });

  it('restores even when manifest cfgPath differs in casing or path separators', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());
    await writeFile(cfgPath, '"Original" {}\n', 'utf8');

    await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });

    const manifestName = (await readdir(backupDir)).find((f) => f.endsWith('.json'))!;
    const manifestFile = join(backupDir, manifestName);
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as { cfgPath: string };
    manifest.cfgPath = manifest.cfgPath.toUpperCase().replace(/\//g, '\\');
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');

    expect(await canRestoreGsiConfig({ cfgDirectory, backupDir })).toBe(true);
    const restored = await restoreGsiConfig({ cfgDirectory, backupDir });
    expect(restored).toEqual({ status: 'RESTORED', path: cfgPath, mode: 'FROM_BACKUP' });
    expect(await readFile(cfgPath, 'utf8')).toBe('"Original" {}\n');
  });

  it('heals corrupted manifest while preserving the original backup', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());
    await writeFile(cfgPath, '"OriginalThirdParty" {}\n', 'utf8');

    await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    const manifestName = (await readdir(backupDir)).find((f) => f.endsWith('.json'))!;
    const manifestFile = join(backupDir, manifestName);
    await writeFile(manifestFile, '{corrupt-json', 'utf8');

    // Corrupted manifest is untrusted for restore
    expect(await canRestoreGsiConfig({ cfgDirectory, backupDir })).toBe(false);
    expect(await restoreGsiConfig({ cfgDirectory, backupDir })).toEqual({
      status: 'NO_ACTION',
      path: cfgPath,
      reason: 'NO_MANIFEST',
    });

    // Reinstalling/repairing heals manifest without overwriting .original.cfg
    await installGsiConfig({ cfgDirectory, token: 'tok-2', port: 3001, backupDir });
    const files = await readdir(backupDir);
    expect(files.some((f) => f.includes('.corrupt-'))).toBe(false);
    expect(files.filter((f) => f.endsWith('.original.cfg'))).toHaveLength(1);
    expect(files.filter((f) => f.endsWith('.pre-repair.cfg'))).toHaveLength(0);

    const restored = await restoreGsiConfig({ cfgDirectory, backupDir });
    expect(restored).toEqual({ status: 'RESTORED', path: cfgPath, mode: 'FROM_BACKUP' });
    expect(await readFile(cfgPath, 'utf8')).toBe('"OriginalThirdParty" {}\n');
  });

  it('rebuilds a corrupted manifest on a no-op reinstall while the cfg is already correct', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());
    await writeFile(cfgPath, '"OriginalThirdParty" {}\n', 'utf8');

    await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    const manifestName = (await readdir(backupDir)).find((f) => f.endsWith('.json'))!;
    await writeFile(join(backupDir, manifestName), 'not-json', 'utf8');

    const same = await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    expect(same.changed).toBe(false);
    expect(await canRestoreGsiConfig({ cfgDirectory, backupDir })).toBe(true);
    expect((await readdir(backupDir)).some((f) => f.includes('.corrupt-'))).toBe(false);

    const restored = await restoreGsiConfig({ cfgDirectory, backupDir });
    expect(restored).toEqual({ status: 'RESTORED', path: cfgPath, mode: 'FROM_BACKUP' });
    expect(await readFile(cfgPath, 'utf8')).toBe('"OriginalThirdParty" {}\n');
  });

  it('does not promote current cfg to original backup when manifest is corrupt and no original exists', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());

    await installGsiConfig({ cfgDirectory, token: 'tok-1', port: 3001, backupDir });
    const manifestName = (await readdir(backupDir)).find((f) => f.endsWith('.json'))!;
    await writeFile(join(backupDir, manifestName), '{corrupt', 'utf8');

    await installGsiConfig({ cfgDirectory, token: 'tok-2', port: 3001, backupDir });
    const files = await readdir(backupDir);
    expect(files.some((f) => f.includes('.corrupt-'))).toBe(false);
    expect(files.some((f) => f.endsWith('.original.cfg'))).toBe(false);
    expect(files.some((f) => f.endsWith('.pre-repair.cfg'))).toBe(false);

    const restored = await restoreGsiConfig({ cfgDirectory, backupDir });
    expect(restored).toEqual({ status: 'RESTORED', path: cfgPath, mode: 'REMOVED' });
  });
  it('rebuilds missing metadata without overwriting an existing original', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());
    await writeFile(cfgPath, '"Original" {}');
    const first = await installGsiConfig({ cfgDirectory, token: 'old', backupDir });
    const manifestName = (await readdir(backupDir)).find((f) => f.endsWith('.json'))!;
    await rm(join(backupDir, manifestName));
    await installGsiConfig({ cfgDirectory, token: 'new', backupDir });
    expect(await readFile(first.backupPath!, 'utf8')).toBe('"Original" {}');
    expect(await restoreGsiConfig({ cfgDirectory, backupDir })).toMatchObject({
      mode: 'FROM_BACKUP',
    });
  });

  it('rebuilds READY metadata with the actual cfg hash', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    const cfgPath = join(cfgDirectory, gsiCfgFileName());
    const actual = renderHudGsiCfg({ token: 'tok' }).replace(/\n/g, '\r\n');
    await writeFile(cfgPath, actual);
    expect((await installGsiConfig({ cfgDirectory, token: 'tok', backupDir })).changed).toBe(false);
    const manifestName = (await readdir(backupDir)).find((f) => f.endsWith('.json'))!;
    const manifest = JSON.parse(await readFile(join(backupDir, manifestName), 'utf8'));
    expect(manifest.installedSha256).toBe(createHash('sha256').update(actual).digest('hex'));
    expect(await restoreGsiConfig({ cfgDirectory, backupDir })).toMatchObject({ mode: 'REMOVED' });
  });
  it('installs and reports READY when manifest cannot be written', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'not-a-directory');
    await writeFile(backupDir, 'file');
    const options = { cfgDirectory, token: 'tok', backupDir };
    expect((await installGsiConfig(options)).changed).toBe(true);
    expect((await inspectGsiConfig(options)).status).toBe('READY');
    expect((await installGsiConfig(options)).changed).toBe(false);
  });
  it('does not back up an older RoundSense cfg with a BOM and leading whitespace', async () => {
    const root = await makeTempDir();
    const { cfgDirectory } = await createFakeCs2Install(join(root, 'CS2'));
    const backupDir = join(root, 'backups');
    await writeFile(join(cfgDirectory, gsiCfgFileName()), '\ufeff  \n"RoundSense old" {}');
    await installGsiConfig({ cfgDirectory, token: 'tok', backupDir });
    expect((await readdir(backupDir)).some((name) => name.endsWith('.original.cfg'))).toBe(false);
  });
});
