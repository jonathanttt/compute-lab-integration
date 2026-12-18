# Windows PowerShell 5.1 or PowerShell 7, x64 Windows.
# .\run-cpu.ps1 -Runner C:\tools\compute-lab.exe
# .\run-cpu.ps1 -Server .\llama-server.exe -Model .\model.gguf -PromptFile .\task.txt
[CmdletBinding()]
param(
    [switch]$Batch,
    [ValidateNotNullOrEmpty()][string]$Runner,
    [ValidateNotNullOrEmpty()][string]$Server,
    [ValidateNotNullOrEmpty()][string]$Model,
    [ValidateNotNullOrEmpty()][string]$PromptFile
)

$ErrorActionPreference = 'Stop'
if ($Batch -and $PromptFile) { throw 'The paired batch uses fixed public fixtures. Use single mode for a custom prompt.' }

function Resolve-LabFile([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item -isnot [System.IO.FileInfo]) { throw "Expected a file: $Path" }
    return $item.FullName
}

function Save-LabDownload([string]$Uri, [string]$Path, [string]$Sha256) {
    $ProgressPreference = 'SilentlyContinue'
    Write-Host ("Downloading and verifying " + [System.IO.Path]::GetFileName($Path))
    Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $Path
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Sha256) {
        throw "SHA256 mismatch: $Path"
    }
}

if ($PSBoundParameters.ContainsKey('Server') -xor $PSBoundParameters.ContainsKey('Model')) {
    throw 'Supply both -Server and -Model, or omit both to download the pinned CPU runtime and model.'
}
if ($Server) {
    $Server = Resolve-LabFile $Server
    $Model = Resolve-LabFile $Model
}
if ($PromptFile) { $PromptFile = Resolve-LabFile $PromptFile }

if (-not $Runner) {
    $Runner = Join-Path $PSScriptRoot 'target\release\compute-lab.exe'
    if (-not (Test-Path -LiteralPath $Runner -PathType Leaf)) {
        $cargo = Get-Command -Name cargo.exe -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if (-not $cargo) {
            throw 'No runner found. Pass -Runner C:\path\to\compute-lab.exe or install Rust with Cargo and C++ build tools, then retry.'
        }
        Push-Location -LiteralPath $PSScriptRoot
        try {
            & $cargo.Source build --release --locked
            if ($LASTEXITCODE -ne 0) { throw "Cargo build failed (exit $LASTEXITCODE)." }
        } finally {
            Pop-Location
        }
    }
}
$Runner = Resolve-LabFile $Runner

$reports = Join-Path $PSScriptRoot 'reports'
[void][System.IO.Directory]::CreateDirectory($reports)
$outFile = Join-Path $reports ("run-" + [guid]::NewGuid().ToString('N') + ".json")
$owned = $null
try {
    if (-not $Server) {
        # Resolve the trailing separator consistently with DirectoryInfo.Parent.
        $tempRoot = (Get-Item -LiteralPath (Join-Path ([System.IO.Path]::GetTempPath()) '.') -Force).FullName
        $name = 'compute-lab-' + [guid]::NewGuid().ToString('N')
        $work = Join-Path $tempRoot $name
        # No -Force: a name collision must fail before ownership is recorded.
        $owned = New-Item -Path $work -ItemType Directory
        $zip = Join-Path $work 'llama-b13418-bin-win-cpu-x64.zip'
        $Model = Join-Path $work 'qwen2.5-0.5b-instruct-q4_k_m.gguf'
        Save-LabDownload 'https://github.com/ggml-org/llama.cpp/releases/download/b13418/llama-b13418-bin-win-cpu-x64.zip' $zip '04e64b1c07fb7ef70a332fcb6ed44accbc444ef56600b3b4046cfdbf870d36b9'
        Save-LabDownload 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf?download=true' $Model '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db'
        $runtime = Join-Path $work 'runtime'
        Expand-Archive -LiteralPath $zip -DestinationPath $runtime
        $Server = Resolve-LabFile (Join-Path $runtime 'llama-server.exe')
    }

    $mode = if ($Batch) { 'batch' } else { 'cpu' }
    $runnerArgs = @($mode, '--server', $Server, '--model', $Model, '--out', $outFile)
    if ($PromptFile) { $runnerArgs += @('--prompt-file', $PromptFile) }
    # Keep native progress/errors on stderr. Read UTF-8 from disk even on PowerShell 5.
    & $Runner @runnerArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "compute-lab failed (exit $LASTEXITCODE)." }
    $report = Get-Content -LiteralPath $outFile -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($Batch) {
        if ($report.schema -ne 'compute-lab.batch.v1' -or !$report.released) { throw 'Incomplete batch' }
        Write-Host ("Comparable pairs: " + $report.comparison.comparable + "   Wrong picks: " + $report.comparison.wrong)
        Write-Host ("Burst jobs: " + $report.burst.jobs.Count + "   Duration (ms): " + $report.burst.elapsedMs)
    } else {
        if ([string]::IsNullOrWhiteSpace($report.completion.text)) { throw "Missing answer in $outFile" }
        Write-Host ("Answer: " + $report.completion.text)
    }
    Write-Host "Report: $outFile"
} finally {
    if ($null -ne $owned) {
        try {
            $resolved = (Resolve-Path -LiteralPath $owned.FullName).ProviderPath
            $dir = Get-Item -LiteralPath $resolved -Force
            if ($dir -isnot [System.IO.DirectoryInfo] -or $dir.FullName -ne $work -or
                $dir.Name -ne $name -or $dir.Parent.FullName -ne $tempRoot -or
                ($dir.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                throw 'Temporary directory changed. Refusing recursive cleanup.'
            }
            Remove-Item -LiteralPath $dir.FullName -Recurse -Force
        } catch {
            Write-Warning "Could not clean temporary files at $work. $_"
        }
    }
}
