# Local, foreground jobs only. Child processes inherit the chosen affinity.
[CmdletBinding(DefaultParameterSetName='Run')]
param(
    [Parameter(ParameterSetName='Status',Mandatory)][switch]$Status,
    [Parameter(ParameterSetName='Run',Mandatory)][scriptblock]$Task,
    [Parameter(ParameterSetName='Run')][ValidateRange(1,14)][int]$Workers=3,
    [Parameter(ParameterSetName='Run')][ValidateRange(0,3600)][int]$WaitSeconds=30
)
$ErrorActionPreference = 'Stop'
$hostProcess = [Diagnostics.Process]::GetCurrentProcess()
$priorMask = $hostProcess.ProcessorAffinity.ToInt64()
$total=[Environment]::ProcessorCount
if ($total -gt 63 -or [IntPtr]::Size -ne 8) {throw "Use 64-bit PowerShell on a single group of up to 63 CPUs."}
$count=[Math]::Max(1,[int][math]::Floor($total*0.70))
$cores=if($total -eq 20){2,18,3,19,4,12,5,13,14,6,15,7,16,17}else{($total-1)..($total-$count)}
if(!$PSBoundParameters.ContainsKey("Workers")){$Workers=[Math]::Min(3,$count)}
$pool = @($cores | Where-Object { $priorMask -band (1L -shl $_) })
if (!$Status -and $pool.Count -lt $Workers) {throw 'Requested worker count exceeds allowed affinity.'}
if (!$Status -and $env:CODEX_LOCAL_WORKERS) {throw 'Already inside a managed task. Use the current allocation.'}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$timer = [Diagnostics.Stopwatch]::StartNew()
$counter = [Diagnostics.PerformanceCounter]::new('Processor','% Processor Time','_Total')
$leases = [Collections.Generic.List[Threading.Mutex]]::new()
$priorEnv = @{}
$changed = $false
try {
    $null=$counter.NextValue()
    Start-Sleep -Milliseconds 1000
    while ($true) {
        $load = [math]::Round($counter.NextValue(),1)
        $mask = 0L
        if ($Status -or $load -lt 85) {
            foreach ($core in $pool) {
                $lock = [Threading.Mutex]::new($false, "Local\CodexCompute-$sid-$core")
                try { $held = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
                if ($held) {
                    $leases.Add($lock)
                    $mask = $mask -bor (1L -shl $core)
                } else { $lock.Dispose() }
                if (!$Status -and $leases.Count -eq $Workers) {break}
            }
        }
        if ($Status) {
            [pscustomobject]@{CpuPercent=$load;Threshold=85;Pool=$pool.Count;FreeSlots=$leases.Count;AllowNewBatch=($load -lt 85 -and $leases.Count -gt 0)}
            return
        }
        if ($leases.Count -eq $Workers) {break}
        foreach ($lease in $leases) { $lease.ReleaseMutex(); $lease.Dispose() }
        $leases.Clear()
        if ($timer.Elapsed.TotalSeconds -ge $WaitSeconds) {
            throw "Deferred before launch. CPU $load% or insufficient shared slots for $Workers workers. Retry later."
        }
        Start-Sleep -Milliseconds 2500
    }
    $hostProcess.ProcessorAffinity = [IntPtr]$mask
    $changed = $true
    $limits = @{
        CODEX_LOCAL_WORKERS="$Workers"
        CARGO_BUILD_JOBS="$Workers"
        CMAKE_BUILD_PARALLEL_LEVEL="$Workers"
        RAYON_NUM_THREADS="$Workers"
        OMP_NUM_THREADS='1'
        OPENBLAS_NUM_THREADS='1'
        MKL_NUM_THREADS='1'
        NUMEXPR_NUM_THREADS='1'
    }
    foreach ($key in $limits.Keys) {
        $priorEnv[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
        [Environment]::SetEnvironmentVariable($key,$limits[$key],'Process')
    }
    & $Task
} finally {
    try {
        if ($changed) { $hostProcess.ProcessorAffinity = [IntPtr]$priorMask }
        foreach ($key in $priorEnv.Keys) { [Environment]::SetEnvironmentVariable($key,$priorEnv[$key],'Process') }
    } finally {
        foreach ($lease in $leases) { $lease.ReleaseMutex(); $lease.Dispose() }
        $counter.Dispose()
        $hostProcess.Dispose()
    }
}
