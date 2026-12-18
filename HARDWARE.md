# Two-PC lab

Use Node.js 22 in the repository root on both PCs. The examples use PowerShell.
PC A is the client (`near`), PC B the peer (`far`). Use an authorized private
LAN. Two PCs suffice for UDP measurements. To test GPU execution on both,
each needs a working GPU and a separately configured Mesh-LLM runtime.
The CPU baseline and HTTP fixture need only one PC.

## 1. Check available VRAM

On A run `node preflight.mjs --out near.json`. On B run
`node preflight.mjs --out far.json`. Copy B's file privately to A.
Use fresh filenames and inspect both files for `ready: true` and `issue: null`.
The check uses NVIDIA's `nvidia-smi` on Windows or Linux. Resolve a reported
driver or device error before using that snapshot.

Each file describes the GPU with the most free VRAM at capture time.
The planner rounds free GiB down, reserves 2 GiB, and accepts 1–32 GiB
of usable capacity per PC, capping larger budgets at 32. `linkMbps` is the
highest reported local link speed. It cannot establish path throughput.
Refresh snapshots after workload changes.

## 2. Measure the path from A to B

On B, start the echo peer. Allow UDP 41000 from A only for the test.

```powershell
$peer = Read-Host "B private IPv4"
node vendor/multi-nic-path-selector/peer.mjs $peer 41000
```

On A, save this as `local.json` in UTF-8 without a BOM. Substitute both
private IPv4 addresses locally. Use `wifi` if that is A's connection.

```json
{
  "rounds": 24,
  "paths": [
    { "id": "ethernet", "source": "<A interface IPv4>", "peer": "<B listening IPv4>", "port": 41000 }
  ]
}
```

For two paths, add a second entry with a distinct ID and source address.
Verify the OS routes independently. The labels do not enforce physical
routing. Omit `relay` unless you have a separate path to measure.

```powershell
node vendor/multi-nic-path-selector/capture.mjs probes.json --lan local.json
```

Stop B with Ctrl+C. Check B's probe count and A's replies. A `null` marks
an unconfigured path or no valid reply within 160 ms. If every probe misses,
check the listener, addresses and firewall. The export contains 18–200
rounds of UDP probe RTTs without addresses. Work echoes carry no inference
payload. Omitting `--lan local.json` runs loopback with injected delays and loss.

## 3. Replay your inputs on A

```powershell
node demo.mjs --preset split --hosts near.json far.json --probes probes.json --out trial-01
```

Use a new output directory. Expect `simulation: true`, two `snapshot` inputs
and `rtt: "lan"`. Omit both host files and the `--hosts` flag to use preset
capacities. One path can drive selection. Paired history needs at least 12
consecutive positive Ethernet and Wi-Fi pairs at the end of the trace.

The split preset models 20 GiB. Depending on capacity and reachability,
it can choose one host, split, or reject. Inspect `simulation.json`.
Bandwidth, compute time, foreground activity and provider responses remain
simulated. Any generated YAML, lock and TOML are planning examples with
synthetic identities. This step launches no workers.

## 4. Run a one-PC inference baseline

With a compatible local llama.cpp server executable and small GGUF on A,
run the following with your own paths.

```powershell
node cpu-lab.mjs "path/to/llama-server.exe" "path/to/small.gguf"
```

This starts two loopback workers requesting CPU execution with one and two
threads, then stops them. Compare `estimatedMs`, `selected` and
`completion.wallMs`. Each worker generates eight calibration tokens in
sequence. Only the selected worker receives the final request for up to
24 tokens.

For servers you already started, use `node native.mjs --ports 8101,8102`
with your actual loopback ports. One port also works. Two workers must
report the same model path. Append `--prefer far` to force the second.
The backend is unverified. Both commands measure whole, non-streaming
requests on one PC.

### Two-host LAN dispatch with worker leases

Use a trusted private test network. Keep each `llama-server` on loopback
and allow only A to reach B's guard on TCP 8190. The guard uses plain HTTP
without client authentication. Both workers receive the prompt for calibration.
They must report the same model filename. This check cannot verify model contents.

Run one guard per worker in its own PowerShell window. Replace B's example
address with its private IPv4 address in both commands that reference it.

```powershell
# On worker B
node lan-guard.mjs --guard --upstream 127.0.0.1:8080 --listen 192.168.1.20:8190 --capacity-gib 24 --slot-gib 16 --lease-ms 300

# On worker A
node lan-guard.mjs --guard --upstream 127.0.0.1:8080 --listen 127.0.0.1:8190 --capacity-gib 24 --slot-gib 16 --lease-ms 300

# On client A: measure /health P95 + jitter, acquire atomic lease, and retarget on contention
node lan-guard.mjs --endpoints "near=127.0.0.1:8190,far=192.168.1.20:8190"
```

The 300 ms lease limits when a job can start. A client may release an
unused lease. A started job holds its slot until the upstream request settles
or reaches the guard timeout (30 s by default). A transport failure cannot
confirm that a backend stopped computing. The dispatcher only retries a
different worker after a pre-start refusal. Foreground signals are explicit.
For the loopback guard on A, POST `{"active":true}` to `/foreground` to
revoke pending grants and stop admissions, then POST `{"active":false}`
to resume. The LAN listener rejects remote foreground control.

## 5. Probe an existing Mesh-LLM deployment

`node measure.mjs --fixture` exercises HTTP streaming against a synthetic
local server. For a live run, first configure the actual model, provider
and stages in Mesh-LLM. The probe expects the v0.81.0 API on A's loopback.
The runtime can forward the fixed greeting request to the selected provider.

```powershell
$env:MESH_PORT = Read-Host "Local API port"
$env:MESH_MODEL = Read-Host "Exact catalog model ID"
$env:MESH_TARGET = Read-Host "Provider ID (64 hex digits)"
$env:MESH_CONSOLE_PORT = Read-Host "Local console port"
node measure.mjs --live
```

Omit the console assignment if unavailable and leave that variable unset.
Use an available, ungated causal-generation provider. A successful run
checks the serving header, measures time to first visible content
(`ttftMs`) and time through the stream's end (`totalMs`).

With console access, `all_stage_counters_advanced` means every stage's
counter increased across a stable topology with at least two endpoint
IDs during the observation window. Other traffic can advance those
counters. The CLI leaves `perRequestSplit`, `physicalHostCount` and
`gpuExecution` unknown.

To substantiate a two-PC GPU split, isolate one request, map each endpoint
to its physical PC, correlate that request with distinct layer ranges in
both runtime traces, and confirm GPU kernel activity for those stages on
each PC. Without that evidence, report only the observations above.

Keep addresses, local configuration, full endpoint IDs, hardware snapshots
and raw logs private. Share redacted timings and counts.
