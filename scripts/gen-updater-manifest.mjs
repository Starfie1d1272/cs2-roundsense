import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_OWNER_REPO = 'Starfie1d1272/cs2-roundsense';
export const DEFAULT_R2_BASE = 'https://dakupdate.starfie1d.top';
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/**
 * Generates paired Tauri v2 native static updater manifests (`latest.json`) for:
 * - R2 primary mirror (pointing to R2 versioned NSIS asset)
 * - GitHub Release authoritative fallback (pointing strictly to GitHub Release asset)
 *
 * Both manifests share the exact same `.sig` signature content and never cross-reference
 * an unavailable mirror.
 */
export function buildUpdaterManifests({
  version,
  assetName,
  signature,
  pubDate = new Date().toISOString(),
  notes = '',
  ownerRepo = DEFAULT_OWNER_REPO,
  r2Base = DEFAULT_R2_BASE,
  platformKey = 'windows-x86_64',
}) {
  const cleanVersion = String(version ?? '')
    .trim()
    .replace(/^v/, '');
  if (!SEMVER_RE.test(cleanVersion)) {
    throw new Error(`Invalid stable SemVer version: ${version}`);
  }
  const cleanAsset = String(assetName ?? '').trim();
  if (!cleanAsset || cleanAsset.includes('/') || cleanAsset.includes('\\')) {
    throw new Error(`Invalid installer asset filename: ${assetName}`);
  }
  const cleanSig = String(signature ?? '').trim();
  if (!cleanSig) {
    throw new Error('Updater signature content must be non-empty');
  }

  const tag = `v${cleanVersion}`;
  const trimmedR2 = r2Base.replace(/\/+$/, '');
  const githubUrl = `https://github.com/${ownerRepo}/releases/download/${tag}/${cleanAsset}`;
  const r2Url = `${trimmedR2}/releases/roundsense/${tag}/${cleanAsset}`;

  const base = {
    version: cleanVersion,
    notes,
    pub_date: pubDate,
  };

  return {
    tag,
    r2Manifest: {
      ...base,
      platforms: {
        [platformKey]: {
          signature: cleanSig,
          url: r2Url,
        },
      },
    },
    githubManifest: {
      ...base,
      platforms: {
        [platformKey]: {
          signature: cleanSig,
          url: githubUrl,
        },
      },
    },
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg?.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const val = argv[++i];
    if (!val || val.startsWith('--')) throw new Error(`Missing value for --${key}`);
    out[key] = val;
  }
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  for (const required of ['version', 'asset-name', 'sig-file', 'out-dir']) {
    if (!args[required]) throw new Error(`Missing required flag --${required}`);
  }
  const signature = await readFile(args['sig-file'], 'utf8');
  const { r2Manifest, githubManifest } = buildUpdaterManifests({
    version: args.version,
    assetName: args['asset-name'],
    signature,
    notes: args.notes ?? '',
    pubDate: args['pub-date'],
    ownerRepo: args['owner-repo'] ?? DEFAULT_OWNER_REPO,
    r2Base: args['r2-base'] ?? DEFAULT_R2_BASE,
  });

  const outDir = resolve(args['out-dir']);
  await mkdir(dirname(resolve(outDir, 'r2/latest.json')), { recursive: true });
  await mkdir(dirname(resolve(outDir, 'github/latest.json')), { recursive: true });
  await writeFile(resolve(outDir, 'r2/latest.json'), JSON.stringify(r2Manifest, null, 2) + '\n');
  await writeFile(
    resolve(outDir, 'github/latest.json'),
    JSON.stringify(githubManifest, null, 2) + '\n',
  );
  console.log(`Generated paired updater manifests in ${outDir}`);
}
