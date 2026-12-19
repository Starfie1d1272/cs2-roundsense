import { cp, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const distDir = resolve(rootDir, 'apps/desktop/dist');
export const sidecarSrc = resolve(distDir, 'sidecar');
export const projectLicenseSrc = resolve(rootDir, 'LICENSE');

export async function findNodeLicense(nodePath) {
  const candidates = [
    resolve(dirname(nodePath), 'LICENSE'),
    resolve(dirname(nodePath), '../LICENSE'),
    resolve(dirname(nodePath), '../share/doc/node/LICENSE'),
  ];
  for (const candidate of candidates) {
    try {
      const s = await stat(candidate);
      if (s.isFile()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export async function resolveNodeExe() {
  if (process.env.ROUNDSENSE_NODE_EXE) {
    return process.env.ROUNDSENSE_NODE_EXE;
  }
  try {
    const realExec = await realpath(process.execPath);
    if (await findNodeLicense(realExec)) {
      return realExec;
    }
  } catch {
    // ignore
  }
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    if (dir.includes('node_modules')) continue;
    for (const name of ['node.exe', 'node']) {
      const candidate = join(dir, name);
      try {
        const s = await stat(candidate);
        if (!s.isFile()) continue;
        const realCandidate = await realpath(candidate);
        if (await findNodeLicense(realCandidate)) {
          return realCandidate;
        }
      } catch {
        // try next
      }
    }
  }
  return process.execPath;
}

export async function assertFile(path, label) {
  try {
    const s = await stat(path);
    if (!s.isFile()) throw new Error('not a file');
  } catch {
    throw new Error(`Missing ${label}: ${path}`);
  }
}

export const THIRD_PARTY_NOTICES = [
  'RoundSense — Third-Party Notices',
  '================================',
  '',
  '1. Node.js Runtime (sidecar/node.exe)',
  '   License: MIT (https://github.com/nodejs/node/blob/main/LICENSE)',
  '   See sidecar/NODE-LICENSE.txt when bundled alongside node.exe.',
  '',
  '2. Tauri & Rust Crates (RoundSense.exe)',
  '   Built with Tauri v2 (Apache-2.0 / MIT), tauri-plugin-updater (Apache-2.0 / MIT),',
  '   and windows-sys (Apache-2.0 / MIT).',
  '',
  '3. CS2 Weapon & Equipment Silhouettes (sidecar/ui/assets/cs2/*.svg)',
  '   Derived from Valve Counter-Strike 2 game HUD icon silhouettes for read-only',
  '   companion display. Counter-Strike 2 is a trademark of Valve Corporation.',
  '',
].join('\r\n');

/**
 * Stages the full Windows runtime closure (sidecar/node.exe, roundsense-server.mjs,
 * ui/, NODE-LICENSE.txt, LICENSE.txt, THIRD-PARTY-NOTICES.txt) into `targetDir`.
 * Shared by both NSIS bundle resources and the manual portable ZIP packager.
 */
export async function stageDesktopResources(targetDir) {
  const nodeExeSrc = await resolveNodeExe();
  await assertFile(resolve(sidecarSrc, 'roundsense-server.mjs'), 'sidecar bundle');
  await assertFile(nodeExeSrc, 'Node executable');
  await assertFile(projectLicenseSrc, 'project LICENSE');

  const nodeLicenseSrc = await findNodeLicense(nodeExeSrc);
  if (!nodeLicenseSrc) {
    throw new Error(`Missing Node.js LICENSE near ${nodeExeSrc}`);
  }

  await rm(targetDir, { recursive: true, force: true });
  await mkdir(resolve(targetDir, 'sidecar'), { recursive: true });

  await cp(projectLicenseSrc, resolve(targetDir, 'LICENSE.txt'));
  await cp(sidecarSrc, resolve(targetDir, 'sidecar'), { recursive: true });
  await cp(nodeExeSrc, resolve(targetDir, 'sidecar/node.exe'));
  await cp(nodeLicenseSrc, resolve(targetDir, 'sidecar/NODE-LICENSE.txt'));
  await writeFile(resolve(targetDir, 'THIRD-PARTY-NOTICES.txt'), THIRD_PARTY_NOTICES, 'utf8');

  return { targetDir, nodeExeSrc, nodeLicenseSrc };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const nsisResourcesDir = resolve(distDir, 'nsis-resources');
  await stageDesktopResources(nsisResourcesDir);
  console.log(`Staged desktop runtime resources: ${nsisResourcesDir}`);
}
