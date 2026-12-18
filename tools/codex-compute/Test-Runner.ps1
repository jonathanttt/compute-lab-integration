$ErrorActionPreference='Stop'
$runner=Join-Path $PSScriptRoot 'Run.ps1'
$before=(Get-Process -Id $PID).ProcessorAffinity.ToInt64()
$omp=$env:OMP_NUM_THREADS
& $runner -Status
try {
    & $runner -Workers 1 -Task {
        $bits=[Convert]::ToString((Get-Process -Id $PID).ProcessorAffinity.ToInt64(),2)
        if ($bits.Replace('0','').Length -ne 1 -or $env:CODEX_LOCAL_WORKERS -ne '1' -or $env:OMP_NUM_THREADS -ne '1') {throw 'Allocation failed'}
        throw 'test-cleanup'
    }
} catch {
    if ($_.Exception.Message -ne 'test-cleanup') {throw}
}
if ((Get-Process -Id $PID).ProcessorAffinity.ToInt64() -ne $before -or $env:OMP_NUM_THREADS -ne $omp -or $env:CODEX_LOCAL_WORKERS) {throw 'Cleanup failed'}
'PASS'
