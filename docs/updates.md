# RoundSense Windows Desktop Auto-Update & NSIS Distribution

This document defines the deployment contract for `SPEC-016` (`016.3`): RoundSense Windows x64
uses Tauri v2's official **NSIS per-user installer** (`currentUser`) and **`tauri-plugin-updater`**
with native minisign verification and dual static `latest.json` endpoints.

## Distribution Artifacts

| Artifact | Purpose | Auto-Update |
| --- | --- | --- |
| `RoundSense_<ver>_x64-setup.exe` | Official Windows x64 NSIS installer (default install entry) | Enabled when signed & stable |
| `RoundSense_<ver>_x64-setup.exe.sig` | Tauri minisign detached signature content for `latest.json` | Used by updater verification |
| `RoundSense-win64-portable.zip` | Manual portable ZIP distribution (`portable.marker` included) | **Disabled** (never self-updates) |

Both artifacts bundle the exact same runtime closure via `scripts/stage-desktop-resources.mjs`:
`RoundSense.exe`, `sidecar/node.exe`, `sidecar/roundsense-server.mjs`, `sidecar/ui/`,
`sidecar/NODE-LICENSE.txt`, `LICENSE.txt`, and `THIRD-PARTY-NOTICES.txt`.

## Fixed Endpoints & R2 Paths

Reuses the existing `dakupdate.starfie1d.top` R2 distribution domain (no new Worker/domain):

1. **Primary mirror (R2)**:
   - Latest manifest: `https://dakupdate.starfie1d.top/releases/roundsense/latest.json` (`Cache-Control: max-age=300`)
   - Versioned assets: `https://dakupdate.starfie1d.top/releases/roundsense/vX.Y.Z/<asset-name>` (immutable)
2. **Authoritative fallback (GitHub Releases)**:
   - Latest manifest: `https://github.com/Starfie1d1272/cs2-roundsense/releases/latest/download/latest.json`
   - Versioned assets: `https://github.com/Starfie1d1272/cs2-roundsense/releases/download/vX.Y.Z/<asset-name>`

Generate both manifests from the same `.sig` file with:

```bash
node scripts/gen-updater-manifest.mjs \
  --version 0.1.4 \
  --asset-name RoundSense_0.1.4_x64-setup.exe \
  --sig-file path/to/RoundSense_0.1.4_x64-setup.exe.sig \
  --out-dir dist/manifests
```

- `dist/manifests/r2/latest.json` points strictly to the R2 versioned asset URL.
- `dist/manifests/github/latest.json` points strictly to the GitHub Release asset URL (never back to R2).
- Both share the exact same `.sig` signature string.

## Production Signing Setup (One-Time Maintainer Action)

> **Status**: `plugins.updater.pubkey` in `apps/desktop/src-tauri/tauri.conf.json` is currently
> intentionally empty (`""`) because `TAURI_SIGNING_PRIVATE_KEY` has not yet been provisioned in
> GitHub Actions secrets. While empty, the updater **fails closed** and never executes unverified files.

1. Generate a dedicated RoundSense signing keypair (keep offline backup of the private key and password):
   ```bash
   pnpm dlx @tauri-apps/cli@2 signer generate -w ~/.tauri/roundsense.key
   ```
2. Store the **private key** and optional password in GitHub Actions Secrets:
   - `TAURI_SIGNING_PRIVATE_KEY`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
3. Put the **public key** string into `apps/desktop/src-tauri/tauri.conf.json` under
   `plugins.updater.pubkey`.
4. Never commit private keys, test keys, or passwords to the repository or PR CI.

## Release Promotion Order

1. Build `RoundSense_<ver>_x64-setup.exe`, `.sig`, and `RoundSense-win64-portable.zip` from the same commit SHA.
2. Generate paired `latest.json` manifests via `scripts/gen-updater-manifest.mjs`.
3. Upload versioned installer + `.sig` to GitHub Release (draft/prerelease until verified) and R2 `releases/roundsense/vX.Y.Z/`.
4. Read back and verify HTTP reachability and signature consistency on both R2 and GitHub URLs.
5. Promote GitHub `latest.json` / latest release and update R2 `releases/roundsense/latest.json` **last**.

## Runtime Lifecycle & Security Guarantees

- **Startup check before sidecar**: Release NSIS installs check for stable updates with a shared
  **5-second total deadline** across endpoints before starting the Node sidecar.
- **Zero noise when up-to-date/offline**: No splash window is shown unless a strictly newer stable
  version is discovered.
- **Local static splash page**: `apps/desktop/src-tauri/dist-updater/index.html` contains only
  status text, progress bar, and Cancel button; it does not depend on `127.0.0.1:3100`.
- **Capability isolation**: `overlay` receives zero updater commands. `settings` receives only
  read-only status plus narrow Cancel/Retry intents.
- **Active CS2/GSI protection**: Background checks (every 2 hours) stage updates silently and only
  apply when `/snapshot` confirms idle (`awaiting` or `stale`). Unknown/error status conservatively
  defers installation to the next launch.
- **Clean handoff**: `on_before_exit` stops the Node sidecar (and releases Windows Job Object,
  PID, and ports 3001/3100), removes the tray icon, and destroys all windows before the passive
  NSIS installer runs.
- **Data preservation**: `%LOCALAPPDATA%\RoundSense` (settings, `gsi-token`, `gsi-backups`,
  `cs2-install-path`, logs) and CS2's GSI cfg are untouched across install, upgrade, and uninstall.
