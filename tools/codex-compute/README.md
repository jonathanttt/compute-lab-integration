# CodexCompute for Windows

Version 1.0.1. Multiple local projects can share CPU slots without sharing Git history. Run this from a reviewed checkout in 64-bit Windows PowerShell 5.1 on a machine with one processor group and up to 63 logical CPUs.

```powershell
.\Test-Runner.ps1
.\Install.ps1
$tools = Join-Path $env:LOCALAPPDATA 'CodexCompute'
& "$tools\Run.ps1" -Status
& "$tools\Run.ps1" -Workers 2 -Task { cmake --build build }
```

The installer copies scripts for the current account, backing up replaced files under `backups`. Rerun after reviewing updates. It leaves Codex instructions, Windows settings and Python packages alone. To restore a previous file, copy its counterpart from the backup directory. To stop using the tools, remove references in your instructions and let active jobs finish.

## Scheduling

The runner shares 70% of logical CPUs, rounded down with at least one slot, across participating foreground PowerShell jobs in the same user session. The 20-CPU layout retains the existing 14-slot mask. Other layouts use the highest logical IDs. Each job may request 1–14 slots within that pool. The runner waits when CPU is at least 85% or slots are unavailable. The default timeout is 30 seconds. It restores process affinity and environment variables on exit. Use explicit child worker limits when tools ignore the environment. Keep asynchronous children within the lifetime of the task. The check happens at launch. It does not throttle existing jobs or guarantee foreground latency.

For Codex, add a short instruction in your own global AGENTS.md to run heavy local builds, tests and simulations through the installed Run.ps1 with bounded parallelism. Keep interactive commands outside the wrapper.

## Optional inference check

OpenVino.ps1 expects the Codex desktop selected Python 3.12 runtime with NumPy. Install compatible OpenVINO wheels into the isolated directory with that interpreter if needed.

```powershell
$framework = (Get-Content "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\selected-framework" -Raw).Trim()
& "$framework\dependencies\python\python.exe" -m pip install --only-binary=:all: --target "$tools\ov312" openvino==2026.5.1
& "$tools\OpenVino.ps1"
```

The test enumerates visible GPUs and NPUs, checks actual execution devices and validates a small convolution. Pass a Python script to the wrapper for compatible work. Select devices explicitly and measure output quality and end-to-end latency.
