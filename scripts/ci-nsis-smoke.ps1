$ErrorActionPreference = 'Stop'

# CI-only NSIS installer & real n -> n+1 auto-update smoke test.
# Uses the pinned workspace @tauri-apps/cli with an ephemeral minisign keypair generated
# inside the runner temp directory; never reads or modifies production secrets.

$repoRoot = (Get-Location).Path
$workDir = Join-Path $env:TEMP 'roundsense-nsis-smoke'
if (Test-Path $workDir) { Remove-Item -Recurse -Force $workDir }
New-Item -ItemType Directory -Path $workDir | Out-Null

$tauriCmd = Join-Path $repoRoot 'apps\desktop\node_modules\.bin\tauri.cmd'
if (-not (Test-Path $tauriCmd)) {
  throw "Pinned @tauri-apps/cli not found at $tauriCmd. Run pnpm install --frozen-lockfile first."
}

$keyFile = Join-Path $workDir 'ephemeral.key'
& $tauriCmd signer generate --ci -f -w $keyFile
if ($LASTEXITCODE -ne 0) { throw 'Failed to generate ephemeral CI signing keypair' }
$pubKey = (Get-Content "$keyFile.pub" -Raw).Trim()
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $keyFile -Raw).Trim()
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''

$sidecarScript = Join-Path $repoRoot 'apps\desktop\dist\nsis-resources\sidecar\roundsense-server.mjs'
$originalSidecar = Get-Content $sidecarScript -Raw

$bundleDir = Join-Path $repoRoot 'apps\desktop\src-tauri\target\release\bundle\nsis'
$deadPort = 49199
$livePort = 49200

function Build-SignedInstaller {
  param(
    [string]$Version,
    [string[]]$Endpoints,
    [string]$OutSubdir
  )
  Set-Content -Path $sidecarScript -Value ($originalSidecar + "`n// roundsense-ci-build: v$Version`n") -NoNewline
  $cfgPath = Join-Path $workDir "tauri.$Version.json"
  $cfgObj = @{
    version = $Version
    plugins = @{
      updater = @{
        pubkey = $pubKey
        requireSignedVersion = $true
        endpoints = $Endpoints
        dangerousInsecureTransportProtocol = $true
        windows = @{
          installMode = 'passive'
        }
      }
    }
  }
  $cfgObj | ConvertTo-Json -Depth 6 | Set-Content -Path $cfgPath -Encoding UTF8

  if (Test-Path $bundleDir) { Remove-Item -Recurse -Force $bundleDir }
  Write-Host "Building signed NSIS installer v$Version..."
  & $tauriCmd build --bundles nsis --config $cfgPath
  if ($LASTEXITCODE -ne 0) { throw "tauri build failed for v$Version" }

  $outDir = Join-Path $workDir $OutSubdir
  New-Item -ItemType Directory -Path $outDir | Out-Null
  $setupExe = Get-ChildItem -Path $bundleDir -Filter '*-setup.exe' | Select-Object -First 1
  $sigFile = Get-ChildItem -Path $bundleDir -Filter '*-setup.exe.sig' | Select-Object -First 1
  if (-not $setupExe -or -not $sigFile) {
    throw "Missing NSIS installer or .sig artifact for v$Version in $bundleDir"
  }
  Copy-Item $setupExe.FullName (Join-Path $outDir $setupExe.Name)
  Copy-Item $sigFile.FullName (Join-Path $outDir $sigFile.Name)
  return @{
    ExeName = $setupExe.Name
    ExePath = (Join-Path $outDir $setupExe.Name)
    SigText = (Get-Content (Join-Path $outDir $sigFile.Name) -Raw).Trim()
    Dir = $outDir
  }
}

function Stop-RoundSenseAndWait {
  Get-Process -Name 'RoundSense' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  $leaked = Get-NetTCPConnection -LocalPort 3100,3001 -State Listen -ErrorAction SilentlyContinue
  if ($leaked) {
    throw "Ports still listening after RoundSense stopped: $($leaked.LocalPort -join ', ')"
  }
}

function Wait-ForHealthAndWindow {
  param([int]$TimeoutSec = 25)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $h = Invoke-RestMethod -Uri 'http://127.0.0.1:3100/health' -TimeoutSec 1
      if ($h.ok -eq $true -and $h.product -eq 'roundsense') {
        $ready = $true
        break
      }
    } catch {}
    Start-Sleep -Milliseconds 250
  }
  if (-not $ready) { throw 'Timed out waiting for RoundSense /health' }

  $windowReady = $false
  while ((Get-Date) -lt $deadline) {
    $proc = Get-Process -Name 'RoundSense' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($proc) {
      $proc.Refresh()
      if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
        $windowReady = $true
        break
      }
    }
    Start-Sleep -Milliseconds 250
  }
  if (-not $windowReady) { throw 'Timed out waiting for RoundSense main settings window handle' }
}

function Start-MockUpdateServer {
  param(
    [int]$Port,
    [string]$ManifestJson,
    [string]$BinaryPath
  )
  $manifestPath = Join-Path $workDir 'mock-latest.json'
  Set-Content -Path $manifestPath -Value $ManifestJson -Encoding UTF8 -NoNewline
  $serverScript = Join-Path $workDir 'mock-server.mjs'
  $serverCode = @"
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const port = Number(process.argv[2]);
const manifest = await readFile(process.argv[3], 'utf8');
const binPath = process.argv[4];
const binName = process.argv[5];
const server = createServer(async (req, res) => {
  try {
    console.log(req.method, req.url);
    if (req.url === '/latest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(manifest);
      return;
    }
    if (req.url === '/' + binName) {
      const data = await readFile(binPath);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(data.length) });
      res.end(data);
      return;
    }
    res.writeHead(404).end();
  } catch (err) {
    console.error(err);
    res.writeHead(500).end(String(err));
  }
});
server.listen(port, '127.0.0.1');
"@
  Set-Content -Path $serverScript -Value $serverCode -Encoding UTF8
  $binName = Split-Path $BinaryPath -Leaf
  $errLog = Join-Path $workDir 'mock-server.err.log'
  $outLog = Join-Path $workDir 'mock-server.out.log'
  $srv = Start-Process -FilePath 'node' -ArgumentList @($serverScript, "$Port", $manifestPath, $BinaryPath, $binName) -PassThru -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    try {
      $null = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/latest.json" -UseBasicParsing -TimeoutSec 1
      $ready = $true
      break
    } catch {}
    Start-Sleep -Milliseconds 100
  }
  if (-not $ready) {
    if (Test-Path $errLog) { Get-Content $errLog }
    throw "Mock update server failed to listen on port $Port"
  }
  return $srv
}

function Read-UpdaterLogTail {
  param([string]$LogPath, [int]$FromLine = 0)
  if (-not (Test-Path $LogPath)) { return '' }
  $lines = @(Get-Content $LogPath)
  if ($lines.Count -le $FromLine) { return '' }
  return ($lines[$FromLine..($lines.Count - 1)] -join "`n")
}

$mockProc = $null
$instDir = Join-Path $env:LOCALAPPDATA 'RoundSense'
$updaterLog = Join-Path $instDir 'logs\updater.log'
try {
  Push-Location (Join-Path $repoRoot 'apps\desktop\src-tauri')
  $v2 = Build-SignedInstaller -Version '0.1.4' -Endpoints @("http://127.0.0.1:$livePort/latest.json") -OutSubdir 'v2'
  $v1 = Build-SignedInstaller -Version '0.1.3' -Endpoints @("http://127.0.0.1:$deadPort/latest.json", "http://127.0.0.1:$livePort/latest.json") -OutSubdir 'v1'
  Pop-Location

  # Restore original sidecar bundle after building CI smoke installers.
  Set-Content -Path $sidecarScript -Value $originalSidecar -NoNewline

  # 1. Silent per-user install of v0.1.3
  Write-Host "Installing $($v1.ExeName) per-user silently..."
  $inst = Start-Process -FilePath $v1.ExePath -ArgumentList @('/S') -PassThru -Wait
  if ($inst.ExitCode -ne 0) { throw "NSIS install of v0.1.3 failed with exit code $($inst.ExitCode)" }

  $installedExe = Join-Path $instDir 'RoundSense.exe'
  $uninstaller = Join-Path $instDir 'uninstall.exe'
  $installedSidecar = Join-Path $instDir 'sidecar\roundsense-server.mjs'
  $requiredFiles = @(
    $installedExe,
    $uninstaller,
    (Join-Path $instDir 'LICENSE.txt'),
    (Join-Path $instDir 'THIRD-PARTY-NOTICES.txt'),
    (Join-Path $instDir 'sidecar\node.exe'),
    $installedSidecar,
    (Join-Path $instDir 'sidecar\NODE-LICENSE.txt'),
    (Join-Path $instDir 'sidecar\ui\overlay.html'),
    (Join-Path $instDir 'sidecar\ui\settings.html')
  )
  foreach ($f in $requiredFiles) {
    if (-not (Test-Path $f)) { throw "Missing installed NSIS file: $f" }
  }
  if (Test-Path (Join-Path $instDir 'portable.marker')) {
    throw 'NSIS install must not contain portable.marker'
  }
  if ((Get-Content $installedSidecar -Raw) -notmatch 'roundsense-ci-build: v0\.1\.3') {
    throw 'Installed sidecar does not match v0.1.3 build marker'
  }

  # 2. Seed user data and record hashes.
  $settingsPath = Join-Path $instDir 'hud-settings.json'
  $tokenPath = Join-Path $instDir 'gsi-token'
  Set-Content -Path $settingsPath -Value '{"awpPriority":"PREFER","position":"lower-left","scale":1.1,"opacity":0.8}' -Encoding UTF8 -NoNewline
  Set-Content -Path $tokenPath -Value 'ci-smoke-gsi-token-0163' -Encoding UTF8 -NoNewline
  $settingsHashBefore = (Get-FileHash $settingsPath -Algorithm SHA256).Hash
  $tokenHashBefore = (Get-FileHash $tokenPath -Algorithm SHA256).Hash
  if (Test-Path $updaterLog) { Remove-Item -Force $updaterLog }

  # 3. Offline / all endpoints unreachable: enters normal startup cleanly within 5s budget + sidecar start.
  Write-Host 'Verifying offline startup fallback (all endpoints down)...'
  $null = Start-Process -FilePath $installedExe -PassThru
  Wait-ForHealthAndWindow -TimeoutSec 20
  $offlineLog = Read-UpdaterLogTail -LogPath $updaterLog
  if ($offlineLog -notmatch 'stage=check' -or $offlineLog -match 'stage=install') {
    throw "Unexpected offline updater.log:`n$offlineLog"
  }
  Stop-RoundSenseAndWait

  # 4. Tampered signature: verify rejection logged and installer never launched.
  Write-Host 'Verifying tampered signature rejection...'
  $lineMark = if (Test-Path $updaterLog) { @(Get-Content $updaterLog).Count } else { 0 }
  $badManifest = @{
    version = '0.1.4'
    pub_date = '2026-12-19T00:00:00Z'
    platforms = @{
      'windows-x86_64' = @{
        signature = 'dGFtcGVyZWQtaW52YWxpZC1zaWduYXR1cmU='
        url = "http://127.0.0.1:$livePort/$($v2.ExeName)"
      }
    }
  } | ConvertTo-Json -Depth 6
  $mockProc = Start-MockUpdateServer -Port $livePort -ManifestJson $badManifest -BinaryPath $v2.ExePath
  $null = Start-Process -FilePath $installedExe -PassThru
  Wait-ForHealthAndWindow -TimeoutSec 25
  $tamperLog = Read-UpdaterLogTail -LogPath $updaterLog -FromLine $lineMark
  if ($tamperLog -notmatch 'stage=verify failed' -or $tamperLog -match 'stage=install') {
    throw "Tampered signature was not rejected at verify stage:`n$tamperLog"
  }
  if ((Get-Content $installedSidecar -Raw) -notmatch 'roundsense-ci-build: v0\.1\.3') {
    throw 'Tampered signature must NOT upgrade sidecar'
  }
  Stop-RoundSenseAndWait
  Stop-Process -Id $mockProc.Id -Force -ErrorAction SilentlyContinue
  $mockProc = $null

  # 5. Same-version manifest: confirm up_to_date logged and installer never launched.
  Write-Host 'Verifying same-version rejection...'
  $lineMark = if (Test-Path $updaterLog) { @(Get-Content $updaterLog).Count } else { 0 }
  $sameManifest = @{
    version = '0.1.3'
    pub_date = '2026-12-19T00:00:00Z'
    platforms = @{
      'windows-x86_64' = @{
        signature = $v1.SigText
        url = "http://127.0.0.1:$livePort/$($v1.ExeName)"
      }
    }
  } | ConvertTo-Json -Depth 6
  $mockProc = Start-MockUpdateServer -Port $livePort -ManifestJson $sameManifest -BinaryPath $v1.ExePath
  $null = Start-Process -FilePath $installedExe -PassThru
  Wait-ForHealthAndWindow -TimeoutSec 20
  $sameLog = Read-UpdaterLogTail -LogPath $updaterLog -FromLine $lineMark
  if ($sameLog -notmatch 'up_to_date' -or $sameLog -match 'stage=install') {
    throw "Same-version manifest did not cleanly report up_to_date without installing:`n$sameLog"
  }
  Stop-RoundSenseAndWait
  Stop-Process -Id $mockProc.Id -Force -ErrorAction SilentlyContinue
  $mockProc = $null

  # 6. Real n -> n+1 update via fallback endpoint (49199 dead -> 49200 alive).
  Write-Host 'Verifying real n -> n+1 upgrade (v0.1.3 -> v0.1.4) with primary endpoint down...'
  $lineMark = if (Test-Path $updaterLog) { @(Get-Content $updaterLog).Count } else { 0 }
  $validManifest = @{
    version = '0.1.4'
    pub_date = '2026-12-19T00:00:00Z'
    platforms = @{
      'windows-x86_64' = @{
        signature = $v2.SigText
        url = "http://127.0.0.1:$livePort/$($v2.ExeName)"
      }
    }
  } | ConvertTo-Json -Depth 6
  $mockProc = Start-MockUpdateServer -Port $livePort -ManifestJson $validManifest -BinaryPath $v2.ExePath
  $null = Start-Process -FilePath $installedExe -PassThru

  $upgraded = $false
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline) {
    if (Test-Path $installedSidecar) {
      $content = Get-Content $installedSidecar -Raw -ErrorAction SilentlyContinue
      if ($content -match 'roundsense-ci-build: v0\.1\.4') {
        $upgraded = $true
        break
      }
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $upgraded) {
    Write-Host '=== updater.log ==='
    if (Test-Path $updaterLog) { Get-Content $updaterLog }
    Write-Host '=== mock-server.out.log ==='
    $mockOut = Join-Path $workDir 'mock-server.out.log'
    if (Test-Path $mockOut) { Get-Content $mockOut }
    Write-Host '=== mock-server.err.log ==='
    $mockErr = Join-Path $workDir 'mock-server.err.log'
    if (Test-Path $mockErr) { Get-Content $mockErr }
    throw 'Timed out waiting for NSIS updater to replace sidecar with v0.1.4'
  }

  Wait-ForHealthAndWindow -TimeoutSec 30
  $upgradeLog = Read-UpdaterLogTail -LogPath $updaterLog -FromLine $lineMark
  if ($upgradeLog -notmatch 'stage=install launching installer version=0\.1\.4') {
    throw "Missing install stage evidence in updater.log:`n$upgradeLog"
  }
  $settingsHashAfter = (Get-FileHash $settingsPath -Algorithm SHA256).Hash
  $tokenHashAfter = (Get-FileHash $tokenPath -Algorithm SHA256).Hash
  if ($settingsHashAfter -ne $settingsHashBefore -or $tokenHashAfter -ne $tokenHashBefore) {
    throw 'User data (hud-settings.json or gsi-token) changed during n -> n+1 upgrade!'
  }
  Write-Host "Real n -> n+1 upgrade verified: sidecar replaced with v0.1.4, user data preserved (settings=$settingsHashAfter, token=$tokenHashAfter)."
  Write-Host '=== updater.log (evidence) ==='
  Get-Content $updaterLog

  Stop-RoundSenseAndWait
  Stop-Process -Id $mockProc.Id -Force -ErrorAction SilentlyContinue
  $mockProc = $null

  # 7. Silent uninstall preserves user data while removing installed binaries.
  Write-Host 'Verifying silent uninstall preserves user data...'
  $uninst = Start-Process -FilePath $uninstaller -ArgumentList @('/S') -PassThru -Wait
  if ($uninst.ExitCode -ne 0) { throw "Uninstall exited with code $($uninst.ExitCode)" }
  Start-Sleep -Seconds 2
  if (Test-Path $installedExe) { throw 'RoundSense.exe still exists after uninstall' }
  if (-not (Test-Path $settingsPath) -or -not (Test-Path $tokenPath)) {
    throw 'User data was deleted by uninstall!'
  }
  if ((Get-FileHash $settingsPath -Algorithm SHA256).Hash -ne $settingsHashBefore -or
      (Get-FileHash $tokenPath -Algorithm SHA256).Hash -ne $tokenHashBefore) {
    throw 'User data hashes changed after uninstall!'
  }
  Write-Host 'NSIS smoke qualification passed!'
} finally {
  Set-Content -Path $sidecarScript -Value $originalSidecar -NoNewline
  if ($mockProc -and -not $mockProc.HasExited) {
    Stop-Process -Id $mockProc.Id -Force -ErrorAction SilentlyContinue
  }
  Get-Process -Name 'RoundSense' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Pop-Location -ErrorAction SilentlyContinue
}
