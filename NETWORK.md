# Network and compute scheduling lab

[Open the interactive network](https://jonathanttt.github.io/compute-lab-integration/network.html) · [Scenarios](topology.mjs) · [Simulator](net-sim.mjs) · [Controls](net-controls.mjs)

This browser simulation explores when a faster remote worker can recover the cost of crossing a busy network. It opens no sockets to workers, reads no device state and runs no inference. The [Rust CPU experiment](RUST.md) measures real local requests separately.

## Change one condition at a time

The default graph has eight candidate hosts A–H, switches S1–S2, access points P1–P2 and routers R1–R3. A submits the batch and can also execute work if eligible. Only infrastructure nodes forward traffic. The coordinates are illustrative.

## Four-site campus

The [17-host view](https://jonathanttt.github.io/compute-lab-integration/network.html#campus) starts in batch playback. Its [four sites](campus.mjs) contain 17 computers, four switches, four access points and five routers joined by 37 links. Watch all 12 tasks on a common clock. Click one task to examine each segment on a slower, phase-based clock. The aggregate counts follow the displayed absolute time, which can move backwards on a new task. Capacity is the sum of eligible devices for the highlighted request. A single model must fit on one machine.

The six fictional catalog entries each replay the batch through the highlighted task with a different VRAM threshold. Selecting one changes only the threshold. A model shown as warm is a scenario assumption or has already completed its simulated startup. No weights or private mesh connections are loaded.

The default campus sends the first request through R1 and R2 to F. Choose the congested trunk preset and check the backup through R5, or disconnect R2 and inspect the alternate placement. Zoom, click a node or link to edit it, or use the settings list for small targets. Changing the graph reruns the whole scenario from the same seed.

- **Batch** — vary task count, spacing in milliseconds, work size, request and response sizes in decimal MB, and the seed. Mixed work repeats long, short, medium, short. Base compute times are 1,200, 210 and 520 ms for long, short and medium respectively.
- **Host** — change compute time multiplier, first-use startup, usable VRAM, trust, power, online state, energy and SSD write allowances, local borrowing hours and foreground return. A multiplier of 0.5 halves compute time.
- **Link** — select Ethernet, Wi-Fi or WAN to load a timing and capacity preset. Then adjust RTT, jitter, loss, bandwidth, background traffic or link availability. Switching presets preserves background load and the connection toggle. Disabling infrastructure disconnects its incident links.

## Execution modes

[Open 四種執行方式](https://jonathanttt.github.io/compute-lab-integration/network.html#modes) for one inference on the 17-host campus. The [four-step walkthrough](README.md#one-inference-four-execution-modes) changes the recommendation three times while keeping the same task and all four options feasible. The estimates come from [mode-engine.mjs](mode-engine.mjs). The browser does not launch HP Z Boost, llama.cpp or Mesh-LLM.

### Read the decision

- Hover over a host to see usable memory, service factor, cold start and foreground time. Hover over a link to inspect nominal and usable bandwidth, RTT, loss and jitter. The access link at A shows the extra jitter separately.
- Click a feasible mode to preview its route. The recommendation stays in green. The animation shows representative exchanges at a teaching pace. Use the cost table for the predicted elapsed time.
- The scans vary one input at a time over every integer from 0 to 128 extra waits or 0 to 80 ms extra jitter. Each point can choose a different route, host or pair. Editing the topology changes the thresholds. For the examples below use the original campus.

### One task, four ways to carry it

A submits 128 input tokens and requests 32 output tokens. The task needs 8 GiB and takes 520 ms on a worker with service factor 1. Input and final reply are fixed at 1 MB and 0.04 MB, including illustrative application data. All remote plans return the final answer through the first worker. The model charges each remote plan the common remote delay once.

| Mode | Compute and memory | Network exchanges |
| --- | --- | --- |
| Local | A needs all 8 GiB. Compute takes 520 ms × A's factor. | None. |
| Borrow a GPU | A runs the application using one remote GPU with at least 8 GiB available. Bulk data is assumed cached. | One request/reply plus the extra waits set by the synchronization slider. Each extra wait models a blocking round trip that cannot overlap compute. Control payloads are assumed negligible. |
| Remote inference (RPC) | One worker holds the entire model. Its service queue adds the configured RPC delay. | One request/reply. Internal GPU synchronization stays on the worker. |
| Two stages | Two distinct remote workers each need 4 GiB. Compute takes 260 ms × the sum of their factors. | One request/reply between A and stage 1, plus 32 round trips between stages for activations and sampled token IDs. |

The synchronization slider counts **extra exposed waits per task**. A CUDA call might overlap other work or be batched with other calls. A count of zero still leaves the one remote request/reply. In the split plan, prefill processes 128 inputs, followed by 31 single-token inputs. Each input sends a 4,096-element FP16 vector across the cut, and each output returns a 4-byte token ID. The two stages therefore exchange `(128 + 31) × 8,192 + 32 × 4 = 1,302,656` bytes. The dependent stages execute in sequence and warm up concurrently. Startup costs the larger cold-start value for a pair, or the selected host's cold-start value otherwise.

### Routing and eligibility

The engine evaluates each eligible host and every ordered pair of eligible remote hosts. Effective VRAM is the smaller of host VRAM and the per-host cap. Set **顯存受限** to cap every host at 4 GiB. Both halves must fit separately. Hosts must pass the campus online, trust, power, energy, storage and local-hour checks. Each participating worker must finish the entire plan plus its guard before or at its foreground deadline. A must be online to submit any request.

For each exchange profile, Dijkstra minimizes the sum of the following link costs. Only infrastructure can forward traffic. Outbound and return traffic use the same links in reverse order. Use the combined outgoing and returning decimal MB and the number of exposed round trips for **that exchange**. A split plan adds its two exchange costs.

```text
effective Mbps = link Mbps × (1 − busy % / 100)
attempt factor = 1 / (1 − loss % / 100)
transfer ms    = combined MB × 8000 / effective Mbps × attempt factor
sync ms        = round trips × link RTT × attempt factor
jitter ms      = round trips × (link jitter + access margin) × attempt factor
total ms       = queue + compute + cold start + sum of transfer, sync and jitter over all hops
```

The extra access margin applies only on the link touching A. Link jitter applies on every hop. This stress case assumes sustained interference across waits. It has no statistical p95 interpretation. Loss uses a geometric retry approximation. Disabled links and 100% loss are disconnected. There are no batch reservations, packet traces, shared radio contention, transport handshakes or mid-request migration in this comparison. The batch simulation below uses a separate seeded timing model.

Lowest feasible total wins. Exact ties follow campus order within a mode and table order across modes. If every mode is blocked the engine declines the task.

### Check the turning points

On **少量同步**, the path to F has 14 ms of base RTT and 1.8 ms of link jitter. With the extra 1 ms at A, each exposed wait costs 16.8 ms. Nine extra waits cost 151.2 ms. Ten cost 168 ms, exceeding the 160 ms RPC queue. This switches the winner to RPC. With four extra waits, raising only the access margin from 24 to 25 ms crosses the same queue threshold.

On **連線不穩**, the shared remote delay is 390 ms. Sweep only the access margin. Borrowing wins through 24 ms, RPC wins from 25 through 64 ms, and local execution wins at 65 ms when F's RPC estimate reaches 728.6 ms against A's 728 ms. These breakpoints depend on the current topology and all other controls.

Run `node --test mode-engine.test.mjs` for deterministic checks of cost arithmetic, memory and deadline gates, alternate paths, disconnected hosts and scan results. Run `node --test` for the repository suite.

## Try these comparisons

Start each comparison from the named preset with seed 42. Follow the same task and compare its candidate routes.

| Scenario | What to inspect |
| --- | --- |
| 跨區借 GPU | The first long request reaches E via R1–R2. Increase the upload from 1 to 10 MB and compare placement of the following short requests. |
| 主幹塞車 | Background traffic leaves 4 Mbps of the 200 Mbps trunk. The first upload takes the extra hop via R3. Compare its delivery time against the uncongested baseline. |
| Wi-Fi 干擾 | Set loss to zero on C's Wi-Fi link. Inspect retries and elapsed time while keeping jitter and background load fixed. |
| 前景搶回 | E returns to foreground at 600 ms with a 100 ms guard. The first reply arrives at about 466 ms. Lower the return time to 550 ms and check why E loses that request. |
| 跨區斷線 | R2 is offline. Compare unreachable hosts E–H with a reachable worker denied by a resource limit. |
| 借用限制 | Only H passes initially. Change the batch UTC hour from 6 to 14, bringing E into its local 09:00–17:00 window. |

## Two schedulers, one GPU

[Open GPU 爭用](https://jonathanttt.github.io/compute-lab-integration/network.html#race). This separate campus preset gives A and M the same snapshot of F, an 80 GiB host offering 24 GiB. Each scheduler wants a 16 GiB slot. The map computes the two upload paths for a 1 kB message on the default campus and highlights the shared hops. A fixed event trace controls time so changing policy preserves all arrival times. Selecting a preset resets the topology editor.

Click **看結果** or pause at 510 ms. Switch strategies at that instant, then revisit 20 and 320 ms. The table shows current values and the final outcome for each strategy. The JSON export contains all four runs.

| Strategy | At 20 ms | At 320 ms | At 510 ms |
| --- | --- | --- | --- |
| Independent decisions | The two local promises total 32 GiB. | F has approved M. | A arrives, bringing approved demand to 32 GiB. |
| Atomic reservation | M cannot claim a slot. | M retries while F is idle. A still holds the slot. | A starts. M is waiting. |
| Reservation with a 300 ms lease | M waits. | A's unused grant expired at 310 ms. M takes it. | F accepts A's delayed command too. |
| Lease with per-slot fencing | M waits. | F has seen M's token 2 for the reused slot. | F rejects A's token 1. |

The allocator can expire a grant without withdrawing a message in flight. Here the worker accepts a start without validating the lease clock. Fencing only rejects generations older than the maximum already accepted on that slot. With 32 GiB, M gets a different slot. A's expired instruction can still pass the generation check. Try 100 ms instead of 500 ms for a timely A. Running jobs renew their grants through 520 ms. No job completes during this trace.

Promises measure scheduling decisions, holds measure valid grants, and approvals measure attempted GPU demand. The excess is the greater of promises or approvals minus capacity, floored at zero. An actual allocation may fail. This simulation omits device execution, network-derived delivery times, persistence across restarts, duplicate suppression and simultaneous writes to a real coordinator.

[Engine](gpu-race.mjs) · [Event tests](gpu-race.test.mjs) · [Map and clock](race-player.mjs) · [Route tests](race-player.test.mjs)

## Three-stream contention

[Open the triad](triad.html) or run `node contention-triad.mjs --csv`.
Each round starts with three empty local lanes, a shared primary F and
a shared backup B. Requests within a group are offset by 0, 12 and 24 ms
plus seeded jitter. F's RTT is either 20 ms throughout or nine 10 ms samples
and one 110 ms sample per shuffled block. Both traces average 20 ms.

Remote requests enter the queue on arrival. Time to first token includes
outbound transit, queueing, prefill and return transit. A policy can only use
replies, 60 ms telemetry and foreground notices that have reached the client.
Foreground windows reject arrivals at F while existing accepted work drains.
The reported handback delay is the time that foreground work waits to start.

Each seed rotates the observed stream through three positions. In the
all-adopt mode those positions share one routing policy and the same workload.
The completion percentiles include late results. Rejected requests have no
latency sample and remain in the denominator for success counts. The 650 ms
deadline affects scoring only. These are simulated results.

[Simulation](contention-triad.mjs) · [Tests](contention-triad.test.mjs) · [LAN setup](HARDWARE.md#two-host-lan-dispatch-with-worker-leases)

## How a request is placed

Each task arrives on a virtual clock. The simulator knows a seeded snapshot of each link for this task, including its jitter and retransmissions, before selecting a host. A stream keyed by seed, task index and link ID keeps unrelated links comparable across edits.

1. Check online status, trust and external power. Compare each host's GiB of usable VRAM, Wh of energy and MiB of SSD writes against the whole batch's minimum requirements. These are fixed eligibility thresholds. They never deplete. The UTC hour and offsets are fixed for the batch, with no daylight saving changes. Lending hours include the start and exclude the end, allow overnight windows and treat equal endpoints as all day.
2. Find the earliest upload arrival at each host using time-dependent Dijkstra. Each hop waits for free transmission slots. The transfer waits for the full previous hop to arrive. Paths are temporary, computed afresh per task. Replies traverse the chosen path in reverse.
3. Estimate end-to-end completion using the equations below. A host approaching foreground use must deliver the reply plus the guard by its cutoff. A blank cutoff permits the whole run. Zero means foreground use starts immediately.
4. Choose the earliest eligible finish. Ties follow host order. Only the winning host and links reserve time. A rejected task reserves nothing. Reservations persist for later decisions. Each worker executes in dispatch order and becomes free before its reply travels back.

```text
effective Mbps = configured Mbps × (1 − background % / 100)
sampled RTT ms = max(0, configured RTT + uniform offset in [−jitter, +jitter])
transmission ms = bytes × 8 / (1,000 × effective Mbps)
compute ms = base ms × host multiplier
queue ms = max(0, worker free time − upload arrival)
finish time = submission time + upload + queue + first-use startup + compute + reply
```

Upload and reply already include link waiting time, serialization, half the sampled RTT per hop and retries. Add no further network charge. Each direction has its own calendar. Only serialization occupies a slot. Traffic can fit into unused gaps before a future reservation.

## Interpretation and tests

Loss is aggregated into waves of logical 1,200-byte packets. Each wave stochastically rounds the expected missing packet count. Retransmitting the missing fraction costs an extra RTT plus transmission and waiting. A disabled link, 100% loss or failure to finish within 16 waves removes that link for the task. Link use counts selected outbound traversals. Bytes, busy time, wait time and retry counts include both directions.

The model assumes full duplex even for Wi-Fi. It omits shared radio airtime, transport congestion control, mid-transfer changes and prediction errors. Greedy placement considers one upload path per host, with no lookahead, task splitting, migration or global optimization. These comparisons describe this graph and workload only.

Run `node --test` from the repository root to check the JavaScript experiments. The network tests require no model, devices or additional packages.
