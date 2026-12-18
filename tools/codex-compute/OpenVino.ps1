# Launch an isolated Python process for compatible OpenVINO workloads.
$pythonArgs = $args
$framework = (Get-Content -LiteralPath "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\selected-framework" -Raw -ErrorAction Stop).Trim()
$python = Join-Path $framework 'dependencies\python\python.exe'
if (!(Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Codex Python runtime unavailable.' }
$ovPath = Join-Path $PSScriptRoot 'ov312'
$before=@{}
try {
    $changes = @{PYTHONPATH=$ovPath; OPENVINO_TELEMETRY_OPTOUT='1'; OMP_NUM_THREADS='1'; OPENBLAS_NUM_THREADS='1'; MKL_NUM_THREADS='1'}
    foreach ($key in $changes.Keys) {
        $before[$key]=[Environment]::GetEnvironmentVariable($key,'Process')
        [Environment]::SetEnvironmentVariable($key,$changes[$key],'Process')
    }
    if (!$pythonArgs.Count) { $pythonArgs=@((Join-Path $PSScriptRoot 'check_devices.py')) }
    & $python -s -B @pythonArgs
    $code=$LASTEXITCODE
} finally {
    foreach ($key in $before.Keys) { [Environment]::SetEnvironmentVariable($key,$before[$key],'Process') }
}
exit $code
