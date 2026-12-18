[CmdletBinding()]
param([switch]$IncludeScreeps)
$ErrorActionPreference='Stop'
$dest=Join-Path $env:LOCALAPPDATA 'CodexCompute'
$files=@('Run.ps1','OpenVino.ps1','check_devices.py','VERSION')
if ($IncludeScreeps) {
    $files+=@('screeps\Start-Economy.ps1','screeps\fast-economy.cjs','screeps\replay_pairs.py')
}
$backup=Join-Path $dest ('backups\'+[guid]::NewGuid().ToString('N'))
foreach ($file in $files) {
    $source=Join-Path $PSScriptRoot $file
    if (!(Test-Path -LiteralPath $source -PathType Leaf)) {throw "Missing $file"}
    if ($file.EndsWith('.ps1')) {
        $null=[scriptblock]::Create([IO.File]::ReadAllText($source))
    }
}
foreach ($file in $files) {
    $source=Join-Path $PSScriptRoot $file
    $target=Join-Path $dest $file
    $saved=Join-Path $backup $file
    $null=[IO.Directory]::CreateDirectory((Split-Path $target))
    $temp=$target+'.'+[guid]::NewGuid().ToString('N')
    if (Test-Path -LiteralPath $target) {
        if ((Get-FileHash -LiteralPath $target).Hash -eq (Get-FileHash -LiteralPath $source).Hash){continue}
        $null=[IO.Directory]::CreateDirectory((Split-Path $saved))
        [IO.File]::Copy($source,$temp)
        [IO.File]::Replace($temp,$target,$saved)
    } else {
        [IO.File]::Copy($source,$target)
    }
    Write-Output "Installed $file"
}
if(Test-Path -LiteralPath $backup){Write-Output "Previous files saved in $backup"}
