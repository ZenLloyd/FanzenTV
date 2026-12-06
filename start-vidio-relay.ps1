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
Write-Host '  Auto-reconnect aktif (tahan sleep / ganti WiFi) ' -ForegroundColor Gray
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

# Clean up any stale processes on the relay port
Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
}
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

# 2. Start local Node server in strict VIDIO_RELAY_ONLY=1 mode
Write-Host "[2/4] Menyalakan local resolver di http://127.0.0.1:$Port ..." -ForegroundColor Yellow
$env:PORT = "$Port"
$env:HOST = '127.0.0.1'
$env:VIDIO_RELAY_ONLY = '1'
$NodeProc = Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $RepoDir -PassThru -NoNewWindow -RedirectStandardOutput $NodeLog -RedirectStandardError (Join-Path $ToolsDir 'relay-node-err.log')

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

function Publish-RelayUrl([string]$Url) {
  $Payload = (@{ url = $Url; updated = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress)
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
}

function Start-CloudflareTunnel {
  if (Test-Path $TunnelLog) { Remove-Item $TunnelLog -Force -ErrorAction SilentlyContinue }
  $proc = Start-Process -FilePath $CloudflaredExe -ArgumentList @('tunnel', '--url', "http://127.0.0.1:$Port", '--protocol', 'http2', '--edge-ip-version', '4', '--no-autoupdate', '--logfile', $TunnelLog) -WorkingDirectory $RepoDir -PassThru -NoNewWindow
  $url = ''
  for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 1
    if ($proc.HasExited) { break }
    if (Test-Path $TunnelLog) {
      $raw = Get-Content $TunnelLog -Raw -ErrorAction SilentlyContinue
      if ($raw -match 'https://[a-z0-9-]+\.trycloudflare\.com') {
        $url = $Matches[0]
        break
      }
    }
  }
  return @{ Proc = $proc; Url = $url }
}

$CfProc = $null
try {
  while (-not $NodeProc.HasExited) {
    Write-Host '[3/4] Membuka Cloudflare Tunnel gratis...' -ForegroundColor Yellow
    $res = Start-CloudflareTunnel
    $CfProc = $res.Proc
    $TunnelUrl = $res.Url

    if (-not $TunnelUrl) {
      Write-Host '[WARN] Gagal buka tunnel, coba lagi dalam 10 detik...' -ForegroundColor Yellow
      if ($CfProc -and -not $CfProc.HasExited) { Stop-Process -Id $CfProc.Id -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Seconds 10
      continue
    }

    Write-Host "      Tunnel aktif: $TunnelUrl" -ForegroundColor Green
    Write-Host '[4/4] Menyambungkan ke https://fanzen-tv.vercel.app ...' -ForegroundColor Yellow
    try {
      Publish-RelayUrl $TunnelUrl
    } catch {
      Write-Host "[WARN] Gagal update relay.json ($($_.Exception.Message)), coba ulang 10 detik..." -ForegroundColor Yellow
      if ($CfProc -and -not $CfProc.HasExited) { Stop-Process -Id $CfProc.Id -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Seconds 10
      continue
    }

    Write-Host ''
    Write-Host '==================================================' -ForegroundColor Green
    Write-Host '  ONLINE! ANTV & Mentari TV siap ditonton di:     ' -ForegroundColor Green
    Write-Host '  https://fanzen-tv.vercel.app                    ' -ForegroundColor White
    Write-Host '==================================================' -ForegroundColor Green
    Write-Host '  Watchdog aktif: otomatis reconnect jika sleep.' -ForegroundColor Gray
    Write-Host '  Tekan Ctrl+C atau tutup jendela untuk mematikan.' -ForegroundColor Gray
    Write-Host ''

    # Health watchdog: check every 45s; if unreachable twice in a row (e.g. after laptop sleep), auto-restart tunnel
    $FailCount = 0
    while (-not $NodeProc.HasExited -and -not $CfProc.HasExited) {
      Start-Sleep -Seconds 45
      $ok = $false
      try {
        $check = & curl.exe -fsS --max-time 6 "$TunnelUrl/healthz" 2>$null
        if ($check -eq 'ok') { $ok = $true }
      } catch {}
      if ($ok) {
        $FailCount = 0
      } else {
        $FailCount++
        Write-Host "[WARN] Tunnel tidak merespons ($FailCount/2)..." -ForegroundColor Yellow
        if ($FailCount -ge 2) {
          Write-Host '[RECONNECT] Memulai ulang Cloudflare Tunnel...' -ForegroundColor Cyan
          if ($CfProc -and -not $CfProc.HasExited) { Stop-Process -Id $CfProc.Id -Force -ErrorAction SilentlyContinue }
          break
        }
      }
    }
  }
} finally {
  Write-Host 'Mematikan local resolver & tunnel...' -ForegroundColor Yellow
  if ($CfProc -and -not $CfProc.HasExited) { Stop-Process -Id $CfProc.Id -Force -ErrorAction SilentlyContinue }
  if ($NodeProc -and -not $NodeProc.HasExited) { Stop-Process -Id $NodeProc.Id -Force -ErrorAction SilentlyContinue }
}
