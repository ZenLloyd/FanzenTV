$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoDir

$Port = 3089
$ToolsDir = Join-Path $RepoDir '.tools'
$CloudflaredExe = Join-Path $ToolsDir 'cloudflared.exe'
$TunnelLog = Join-Path $ToolsDir 'cloudflared.log'
$NodeLog = Join-Path $ToolsDir 'relay-node.log'

Write-Host '==================================================' -ForegroundColor Cyan
Write-Host '  FazenTV Local Vidio Resolver (ANTV & Mentari)   ' -ForegroundColor Cyan
Write-Host '  Mode aman: hanya kirim token ~2 KB (0% video)   ' -ForegroundColor Gray
Write-Host '==================================================' -ForegroundColor Cyan

if (-not (Test-Path $ToolsDir)) {
  New-Item -ItemType Directory -Path $ToolsDir | Out-Null
}

# 1. Ensure official cloudflared binary is available
$SystemCf = Get-Command cloudflared -ErrorAction SilentlyContinue
if ($SystemCf) {
  $CloudflaredExe = $SystemCf.Source
} elseif (-not (Test-Path $CloudflaredExe)) {
  Write-Host '[1/4] Mengunduh cloudflared resmi dari Cloudflare...' -ForegroundColor Yellow
  & curl.exe -fL --progress-bar -o $CloudflaredExe 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $CloudflaredExe)) {
    throw 'Gagal mengunduh cloudflared.exe'
  }
  Write-Host '      Selesai diunduh.' -ForegroundColor Green
}

# Clean up any leftover relay log
if (Test-Path $TunnelLog) { Remove-Item $TunnelLog -Force -ErrorAction SilentlyContinue }

# 2. Start local Node server in strict VIDIO_RELAY_ONLY=1 mode
Write-Host "[2/4] Menyalakan local resolver di http://127.0.0.1:$Port ..." -ForegroundColor Yellow
$env:PORT = "$Port"
$env:HOST = '127.0.0.1'
$env:VIDIO_RELAY_ONLY = '1'
$NodeProc = Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $RepoDir -PassThru -NoNewWindow -RedirectStandardOutput $NodeLog -RedirectStandardError (Join-Path $ToolsDir 'relay-node-err.log')

# Wait for /healthz
$Healthy = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 300
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/healthz" -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -eq 200) { $Healthy = $true; break }
  } catch {}
}
if (-not $Healthy) {
  Write-Host '[ERROR] Node resolver gagal start.' -ForegroundColor Red
  if ($NodeProc -and -not $NodeProc.HasExited) { Stop-Process -Id $NodeProc.Id -Force }
  exit 1
}

# 3. Start Cloudflare Quick Tunnel (no account required)
Write-Host '[3/4] Membuka Cloudflare Tunnel gratis...' -ForegroundColor Yellow
$CfProc = Start-Process -FilePath $CloudflaredExe -ArgumentList @('tunnel', '--url', "http://127.0.0.1:$Port", '--no-autoupdate', '--logfile', $TunnelLog) -WorkingDirectory $RepoDir -PassThru -NoNewWindow

$TunnelUrl = ''
for ($i = 0; $i -lt 45; $i++) {
  Start-Sleep -Seconds 1
  if (Test-Path $TunnelLog) {
    $raw = Get-Content $TunnelLog -Raw -ErrorAction SilentlyContinue
    if ($raw -match 'https://[a-z0-9-]+\.trycloudflare\.com') {
      $TunnelUrl = $Matches[0]
      break
    }
  }
}

if (-not $TunnelUrl) {
  Write-Host '[ERROR] Gagal mendapatkan URL Cloudflare Tunnel.' -ForegroundColor Red
  if ($CfProc -and -not $CfProc.HasExited) { Stop-Process -Id $CfProc.Id -Force }
  if ($NodeProc -and -not $NodeProc.HasExited) { Stop-Process -Id $NodeProc.Id -Force }
  exit 1
}

Write-Host "      Tunnel aktif: $TunnelUrl" -ForegroundColor Green

# 4. Publish tunnel URL to separate 'relay-url' branch (never touches main or triggers Vercel rebuild)
Write-Host '[4/4] Menyambungkan ke https://fanzen-tv.vercel.app ...' -ForegroundColor Yellow
$Payload = (@{ url = $TunnelUrl; updated = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress)
$TempJson = Join-Path $ToolsDir 'relay.json'
[System.IO.File]::WriteAllText($TempJson, $Payload, [System.Text.UTF8Encoding]::new($false))

node -e "
const { execFileSync } = require('child_process');
const blob = execFileSync('git', ['hash-object', '-w', process.argv[1]], { encoding: 'utf8' }).trim();
const tree = execFileSync('git', ['mktree'], { input: '100644 blob ' + blob + '\trelay.json\n', encoding: 'utf8' }).trim();
const commit = execFileSync('git', ['commit-tree', tree, '-m', 'Update local Vidio relay URL'], { encoding: 'utf8' }).trim();
execFileSync('git', ['push', 'origin', commit + ':refs/heads/relay-url', '--force'], { stdio: 'inherit' });
" $TempJson
if ($LASTEXITCODE -ne 0) { throw 'Gagal push relay.json ke branch relay-url' }

Write-Host ''
Write-Host '==================================================' -ForegroundColor Green
Write-Host '  ONLINE! ANTV & Mentari TV siap ditonton di:     ' -ForegroundColor Green
Write-Host '  https://fanzen-tv.vercel.app                    ' -ForegroundColor White
Write-Host '==================================================' -ForegroundColor Green
Write-Host '  Biarkan jendela ini terbuka selama menonton.' -ForegroundColor Gray
Write-Host '  Tekan Ctrl+C atau tutup jendela untuk mematikan.' -ForegroundColor Gray
Write-Host ''

try {
  while (-not $NodeProc.HasExited -and -not $CfProc.HasExited) {
    Start-Sleep -Seconds 2
  }
} finally {
  Write-Host 'Mematikan local resolver & tunnel...' -ForegroundColor Yellow
  if ($CfProc -and -not $CfProc.HasExited) { Stop-Process -Id $CfProc.Id -Force -ErrorAction SilentlyContinue }
  if ($NodeProc -and -not $NodeProc.HasExited) { Stop-Process -Id $NodeProc.Id -Force -ErrorAction SilentlyContinue }
}
