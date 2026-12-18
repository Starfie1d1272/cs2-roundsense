import { cp, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import JSZip from 'jszip';
import { assertFile, distDir, rootDir, stageDesktopResources } from './stage-desktop-resources.mjs';

const hostExeSrc =
  process.env.ROUNDSENSE_HOST_EXE ||
  resolve(rootDir, 'apps/desktop/src-tauri/target/release/RoundSense.exe');
const fallbackHostExeSrc = resolve(
  rootDir,
  'apps/desktop/src-tauri/target/release/roundsense-desktop.exe',
);

let resolvedHostExe = hostExeSrc;
try {
  await assertFile(resolvedHostExe, 'Tauri release executable');
} catch {
  resolvedHostExe = fallbackHostExeSrc;
  await assertFile(resolvedHostExe, 'Tauri release executable');
}

const stageDir = resolve(distDir, 'RoundSense-win64');
const zipOut = resolve(distDir, 'RoundSense-win64-portable.zip');

await stageDesktopResources(stageDir);
await cp(resolvedHostExe, resolve(stageDir, 'RoundSense.exe'));
// Explicit marker so portable builds never enter the managed NSIS auto-update flow.
await writeFile(
  resolve(stageDir, 'portable.marker'),
  'RoundSense portable manual distribution (auto-update disabled).\r\n',
  'utf8',
);

const zip = new JSZip();
async function addDirToZip(dir, prefix) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = relative(stageDir, full).replace(/\\/g, '/');
    const zipPath = `${prefix}/${rel}`;
    if (entry.isDirectory()) {
      await addDirToZip(full, prefix);
    } else if (entry.isFile()) {
      zip.file(zipPath, await readFile(full));
    }
  }
}

await addDirToZip(stageDir, 'RoundSense-win64');
const buffer = await zip.generateAsync({
  type: 'nodebuffer',
  compression: 'DEFLATE',
  compressionOptions: { level: 6 },
});
await writeFile(zipOut, buffer);

const sizeMb = (buffer.byteLength / (1024 * 1024)).toFixed(2);
console.log(`Packaged Windows portable ZIP: ${zipOut} (${sizeMb} MB)`);
