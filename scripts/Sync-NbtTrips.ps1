param(
    [string]$GasUrl = '',
    [string]$ApiToken = '',
    [string]$NbtHost = '169.254.199.99',
    [string]$NbtUser = 'root',
    [string]$RemoteDir = '/var/opt/hmi/data/rw/NbtAndroidAutoRT/trips',
    [string]$LocalBackupDir = '',
    [string]$ConfigPath = '',
    [switch]$DryRun,
    [switch]$LocalOnly
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($LocalBackupDir)) {
    $LocalBackupDir = Join-Path $PSScriptRoot '..\local\nbt-trips'
}
if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $PSScriptRoot '..\local\sync-config.json'
}

if ((Test-Path $ConfigPath)) {
    try {
        $cfg = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([string]::IsNullOrWhiteSpace($GasUrl) -and $cfg.gasUrl) { $GasUrl = [string]$cfg.gasUrl }
        if ([string]::IsNullOrWhiteSpace($ApiToken) -and $cfg.apiToken) { $ApiToken = [string]$cfg.apiToken }
    } catch {
        Write-Warning "Failed to read config file: $ConfigPath ($($_.Exception.Message))"
    }
}

if ([string]::IsNullOrWhiteSpace($GasUrl) -and $env:F11_GAS_URL) { $GasUrl = $env:F11_GAS_URL }
if ([string]::IsNullOrWhiteSpace($ApiToken) -and $env:F11_API_TOKEN) { $ApiToken = $env:F11_API_TOKEN }

$pendingLocal = Join-Path $LocalBackupDir 'pending'
$sentLocal = Join-Path $LocalBackupDir 'sent'
New-Item -ItemType Directory -Force -Path $pendingLocal | Out-Null
New-Item -ItemType Directory -Force -Path $sentLocal | Out-Null

$sshOpts = @(
    '-oHostKeyAlgorithms=+ssh-rsa',
    '-oPubkeyAcceptedAlgorithms=+ssh-rsa',
    '-oMACs=+hmac-sha1',
    '-oForwardAgent=no',
    '-oConnectTimeout=8'
)
$remoteTarget = "$NbtUser@$NbtHost"

function Invoke-NbtSsh {
    param([string]$RemoteCmd)
    $args = @()
    $args += $sshOpts
    $args += $remoteTarget
    $args += $RemoteCmd
    $out = & ssh @args 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "SSH failed (exit=$LASTEXITCODE): $($out -join ' ')"
    }
    return $out
}

$fetched = 0
$uploaded = 0
$deduped = 0
$failed = 0
$remoteFiles = @()

if (-not $LocalOnly) {
    Write-Host "[1/3] Listing pending trip JSON files on $remoteTarget ..."
    $listCmd = "ls -1 $RemoteDir/pending/*.json 2>/dev/null || true"
    $lines = Invoke-NbtSsh -RemoteCmd $listCmd
    foreach ($line in $lines) {
        $trimmed = ([string]$line).Trim()
        if ($trimmed -match '\.json$' -and $trimmed -notmatch '\.tmp$') {
            $remoteFiles += $trimmed
        }
    }
    Write-Host "Found $($remoteFiles.Count) remote pending file(s)."

    foreach ($rPath in $remoteFiles) {
        $name = Split-Path -Path $rPath -Leaf
        $localPath = Join-Path $pendingLocal $name
        try {
            $rawLines = Invoke-NbtSsh -RemoteCmd "cat '$rPath'"
            $rawText = ($rawLines -join "`n").Trim()
            if ([string]::IsNullOrWhiteSpace($rawText)) {
                throw "Empty file content"
            }
            $null = $rawText | ConvertFrom-Json
            Set-Content -Path $localPath -Value $rawText -Encoding UTF8 -NoNewline
            $fetched++
        } catch {
            Write-Warning "Failed to fetch $name : $($_.Exception.Message)"
            $failed++
        }
    }
} else {
    Write-Host "[1/3] LocalOnly mode: skipping SSH fetch."
}

$localFiles = Get-ChildItem -Path $pendingLocal -Filter '*.json' -File -ErrorAction SilentlyContinue | Sort-Object Name
Write-Host "[2/3] Processing $($localFiles.Count) local pending file(s)..."

foreach ($file in $localFiles) {
    $name = $file.Name
    try {
        $rawText = Get-Content -Path $file.FullName -Raw -Encoding UTF8
        $obj = $rawText | ConvertFrom-Json
        if (-not $obj.tx_id -or [string]::IsNullOrWhiteSpace([string]$obj.tx_id)) {
            throw "Missing tx_id field"
        }
        if ($DryRun) {
            Write-Host "  [DRY-RUN] Would upload $name (tx_id=$($obj.tx_id), source=$($obj.source))"
            $uploaded++
            continue
        }
        if ([string]::IsNullOrWhiteSpace($GasUrl) -or [string]::IsNullOrWhiteSpace($ApiToken)) {
            throw "GasUrl and ApiToken are required when not using -DryRun"
        }
        $bodyObj = @{
            token = $ApiToken
            action = 'append_obd'
            payload = $obj
        }
        $bodyJson = $bodyObj | ConvertTo-Json -Depth 8 -Compress
        $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($bodyJson)
        $resp = Invoke-RestMethod -Uri $GasUrl -Method Post -ContentType 'text/plain;charset=utf-8' -Body $bodyBytes -TimeoutSec 15
        if (-not $resp -or $resp.ok -ne $true) {
            $errMsg = if ($resp -and $resp.error) { [string]$resp.error } else { 'Unexpected GAS response' }
            throw $errMsg
        }
        if ($resp.deduped -eq $true) {
            $deduped++
            Write-Host "  [DEDUP] $name (tx_id=$($obj.tx_id))"
        } else {
            $uploaded++
            Write-Host "  [OK] $name (tx_id=$($obj.tx_id))"
        }

        if (-not $LocalOnly) {
            $remotePending = "$RemoteDir/pending/$name"
            $remoteSent = "$RemoteDir/sent/$name"
            $ackCmd = "mkdir -p '$RemoteDir/sent'; if test -f '$remotePending'; then mv -f '$remotePending' '$remoteSent'; fi; n=0; for f in `$(ls -1t '$RemoteDir/sent'/*.json 2>/dev/null); do n=`$((n+1)); if test `$n -gt 100; then rm -f `"`$f`"; fi; done"
            $null = Invoke-NbtSsh -RemoteCmd $ackCmd
        }

        Move-Item -Path $file.FullName -Destination (Join-Path $sentLocal $name) -Force
    } catch {
        Write-Warning "  [FAIL] $name : $($_.Exception.Message)"
        $failed++
    }
}

Write-Host "[3/3] Summary: fetched=$fetched uploaded=$uploaded deduped=$deduped failed=$failed"
if ($failed -gt 0) {
    exit 1
}
