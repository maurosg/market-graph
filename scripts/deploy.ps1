[CmdletBinding(DefaultParameterSetName = 'Deploy')]
param(
    [Parameter(ParameterSetName = 'Check', Mandatory)][switch]$Check,
    [Parameter(ParameterSetName = 'Prepare', Mandatory)][switch]$Prepare,
    [Parameter(ParameterSetName = 'Rollback', Mandatory)][string]$Rollback
)

$ErrorActionPreference = "Stop"
$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ServerUser = if ($env:SERVER_USER) { $env:SERVER_USER } else { "deploy" }
$ServerHost = if ($env:SERVER_HOST) { $env:SERVER_HOST } else { "89.117.48.70" }
$RemoteDir = if ($env:REMOTE_DIR) { $env:REMOTE_DIR } else { "/var/www/market-graph" }
if ($ServerUser -cnotmatch '^[a-z_][a-z0-9_-]*$' -or
    $ServerHost -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]*$' -or
    $RemoteDir -notmatch '^/[a-zA-Z0-9_/-]+$' -or $RemoteDir -eq '/') {
    throw 'SERVER_USER, SERVER_HOST o REMOTE_DIR non valido.'
}

$Target = "$ServerUser@$ServerHost"
$Activation = Get-Content -Raw (Join-Path $PSScriptRoot "activate-release.sh")
# Strip CR at the receiving end for Windows PowerShell 5.1 as well.
$RemoteBash = "tr -d '\015' | bash -s --"
if ($Rollback) {
    if ($Rollback -notmatch '^[0-9]{8}T[0-9]{6}Z-[0-9]+$') {
        throw 'Uso: .\scripts\deploy.ps1 [-Check | -Prepare | -Rollback ID]'
    }
    $Activation | & ssh $Target $RemoteBash $RemoteDir $Rollback rollback
    exit $LASTEXITCODE
}

$ReleaseId = "$((Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ'))-$PID$(Get-Random -Maximum 32767)"
$Archive = Join-Path ([System.IO.Path]::GetTempPath()) "zsolver-market-graph-$ReleaseId.tar.gz"
try {
    & git -C $ProjectDir archive --format=tar.gz "--output=$Archive" HEAD
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($Check) {
        & tar -tzf $Archive
        exit $LASTEXITCODE
    }

    $Mode = if ($Prepare) { "prepare" } else { "deploy" }
    Write-Host "Market Graph: $Mode su $Target, release $ReleaseId"
    & ssh $Target "test -f '$RemoteDir/production.env' && mkdir -p '$RemoteDir/releases' && mkdir '$RemoteDir/releases/$ReleaseId'"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & scp $Archive "${Target}:$RemoteDir/releases/$ReleaseId/app.tar.gz"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $Activation | & ssh $Target $RemoteBash $RemoteDir $ReleaseId $Mode
    exit $LASTEXITCODE
}
finally {
    if (Test-Path $Archive) { Remove-Item $Archive }
}
