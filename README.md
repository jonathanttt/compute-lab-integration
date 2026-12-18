# Compute Lab · Rust inference and network scheduling

**Compute Lab 09 / 09** · [All labs](#lab-directory) · [Previous lab](https://github.com/jonathanttt/mesh-llm-bridge)

[CPU batch replay](https://jonathanttt.github.io/compute-lab-integration/) · [8 hosts](https://jonathanttt.github.io/compute-lab-integration/network.html) · [17 hosts](https://jonathanttt.github.io/compute-lab-integration/network.html#campus) · [Three-stream contention & LeaseGuard](https://jonathanttt.github.io/compute-lab-integration/triad.html) · [Run Rust locally](RUST.md) · [Two-PC simulation](https://jonathanttt.github.io/compute-lab-integration/#sim) · [Hardware guide](HARDWARE.md)

## One inference, four execution modes

[Open 四種執行方式 on the 17-host campus](https://jonathanttt.github.io/compute-lab-integration/network.html#modes). Start on the default map with **少量同步**. Keep each change for the next step. All four plans stay feasible for the same 8 GiB task.

| Step | Change one input | Predicted winner | Finish |
| --- | --- | --- | ---: |
| 1 | Start with 4 extra waits and 1 ms extra jitter | Borrow F's GPU | 181.8 ms |
| 2 | Raise **借卡同步次數** to 32 | Send the full request to F | 274.6 ms |
| 3 | Expand **排隊與顯存** and raise **RPC 排隊時間** to 200 ms | Split the model across F and H | 287.7 ms |
| 4 | Raise **遠端額外等待** to 500 ms | Run locally on A | 728.0 ms |

For a second test, select **連線不穩** and vary only **網路抖動 Jitter**. The recommendation moves from borrowing a GPU at 0–24 ms to remote inference at 25–64 ms to local execution at 65–80 ms. Hover over a host or link to inspect its inputs. Click a feasible mode to preview its path without overriding the recommendation.

These are synthetic estimates. The browser runs no HP Z Boost, llama.cpp or Mesh-LLM workload. See [costs, assumptions and tests](NETWORK.md#execution-modes).

## CPU measurements and network simulations

**[Run the GPU contention experiment](https://jonathanttt.github.io/compute-lab-integration/network.html#race)** in the campus simulator. Pause at 510 ms and switch between four policies to see which one lets a delayed command run on a reassigned slot. [Read the event model](NETWORK.md#two-schedulers-one-gpu).

- **Measured CPU batch** — Start two persistent llama.cpp processes on one PC and compare three workloads in both orders. In the [saved run](batch-sample.mjs) the controller picked the faster worker in six of six comparable trials. A second phase sent six live jobs through two FIFO queues with a synthetic foreground deadline on B. [Reproduce with PowerShell](RUST.md) using `.\run-cpu.ps1 -Batch`.
- **Simulated network** — [Edit the topology](https://jonathanttt.github.io/compute-lab-integration/network.html) connecting eight or seventeen hosts through Ethernet, Wi-Fi, switches, access points and routers. Follow requests and replies over a busy trunk, move a foreground deadline or disconnect a router. All costs here are synthetic. See [model and limits](NETWORK.md).

## Lab directory

| Lab | Decision | Repository | Interactive demo |
| --- | --- | --- | --- |
| 01 · Measurement | How often does a good average hide a slow reply? | [rtt-replay-lab](https://github.com/jonathanttt/rtt-replay-lab) | [Open 01](https://jonathanttt.github.io/rtt-replay-lab/) |
| 02 · Availability | When should a shared PC stop accepting jobs? | [desktop-lending-guard](https://github.com/jonathanttt/desktop-lending-guard) | [Open 02](https://jonathanttt.github.io/desktop-lending-guard/) |
| 03 · Capacity | Can every stage reserve its GPU before work starts? | [stage-gang-lab](https://github.com/jonathanttt/stage-gang-lab) | [Open 03](https://jonathanttt.github.io/stage-gang-lab/) |
| 04 · Network | When is a second interface worth switching to? | [multi-nic-path-selector](https://github.com/jonathanttt/multi-nic-path-selector) | [Open 04](https://jonathanttt.github.io/multi-nic-path-selector/) |
| 05 · Placement | Can a distant idle worker beat a nearby busy one? | [network-aware-placement](https://github.com/jonathanttt/network-aware-placement) | [Open 05](https://jonathanttt.github.io/network-aware-placement/) |
| 06 · Migration | Will the saved compute time pay for the move? | [adaptive-workload-migration](https://github.com/jonathanttt/adaptive-workload-migration) | [Open 06](https://jonathanttt.github.io/adaptive-workload-migration/) |
| 07 · Execution | Where can the operators run without exceeding capacity? | [dora-placement-planner](https://github.com/jonathanttt/dora-placement-planner) | [Open 07](https://jonathanttt.github.io/dora-placement-planner/) |
| 08 · Verification | Which worker actually answered the request? | [mesh-llm-bridge](https://github.com/jonathanttt/mesh-llm-bridge) | [Open 08](https://jonathanttt.github.io/mesh-llm-bridge/) |
| 09 · Integration | How do the policies behave together? | [compute-lab-integration](./) | [Open 09](https://jonathanttt.github.io/compute-lab-integration/) |

<details>
<summary>How the eight experiments connect to Lab 09</summary>

1. [rtt-replay-lab](https://github.com/jonathanttt/rtt-replay-lab) compares past path policies on paired samples. This diagnostic has no vote in live path selection.
2. [desktop-lending-guard](https://github.com/jonathanttt/desktop-lending-guard) checks near-host eligibility with a foreground and power scenario.
3. [stage-gang-lab](https://github.com/jonathanttt/stage-gang-lab) plans contiguous stages and checks all reservations and warmups together.
4. [multi-nic-path-selector](https://github.com/jonathanttt/multi-nic-path-selector) selects the remote path from a rolling RTT and loss window.
5. [network-aware-placement](https://github.com/jonathanttt/network-aware-placement) ranks eligible whole-model workers, including the real CPU dispatch path.
6. [adaptive-workload-migration](https://github.com/jonathanttt/adaptive-workload-migration) estimates whether moving a later batch job pays for its checkpoint and warmup.
7. [dora-placement-planner](https://github.com/jonathanttt/dora-placement-planner) pins the chosen stage graph to example machines in a Dora descriptor.
8. [mesh-llm-bridge](https://github.com/jonathanttt/mesh-llm-bridge) builds the illustrative topology lock and verifies the target provider.

The [source manifest](sources.json) pins copied modules to Git commits and SHA-256 digests. Tests check the local copies. Updating an independent demo does not silently change the integrated policy.

</details>

## Earlier single-request experiment

Can a scheduler choose a worker from measurements and get a real answer back? The Rust controller starts two native llama.cpp processes on one PC, calibrates them, and sends one task to the lower estimated cost worker. The [saved run](runtime-sample.mjs) selected six CPU threads over two and generated “小安需要在週五前提交網路測試報告。” in 440.3 ms. The full run took 4.49 s including hashing, loading, calibration and cleanup.

On Windows x64 with a Rust toolchain, run `.\run-cpu.ps1` to reproduce the experiment. The script can also use an existing binary. The default run temporarily downloads about 519 MB. Use the [offline option](RUST.md) to reuse local files.

| Path | What runs | What the result establishes |
| --- | --- | --- |
| Rust `compute-lab batch` | 12 sequential A/B completions and six scheduled requests after calibration | Local response times, queue delays and handoff under a modeled deadline |
| `network.html` | A browser-only discrete event simulator with a seeded link snapshot | How routes and placements change under explicit assumptions |
| Rust `compute-lab cpu` | A local controller, two CPU workers and one complete chat request | Measured dispatch, generation, reply checks and shutdown |
| JS simulation or `demo.mjs` | A deterministic policy with optional host snapshots and UDP samples | Scheduling decisions, including rejection and failure handling |
| Earlier `cpu-lab.mjs` | Two local llama.cpp processes with a small story model | Real generation on the worker selected by the whole-request planner |
| `measure.mjs --live` | A streaming request to a separately configured Mesh-LLM endpoint | Provider identity checks, response timings, optional stage counter changes |

The public page replays saved CPU measurements or a local JSON import. All inference runs outside the browser. This project has not yet established a two-host GPU split.

## Follow one task through all eight experiments

Select **JS · 雙機模擬** to watch a single meeting note become a one-line action item. Choose a preset, pause at any numbered step, change the speed or jump to the outcome. Editing the parameters starts a new replay. Reduced-motion mode opens this simulation on the outcome.

1. The replay compares past network samples. The path selector evaluates current reachability and link scores.
2. The desktop guard checks whether A can lend its GPU. The whole-model planner evaluates eligible hosts.
3. If neither host fits, the stage planner searches contiguous splits. The deployment planner validates the selected assignments. All reserved stages must acknowledge warmup.
4. The simulated provider replies through the first stage. The bridge checks HTTP status, the served-by identity and the message. Only a verified fixture can populate `execution.response`. Failed runs omit steps they never reached.
5. After release, the migration estimator checks a separate, checkpointable follow-up batch. The completed inference stays on its original assignment.

The prompt and reference answer are fixed examples. The estimated transfer sizes are independent of their character counts. Packet motion, layer progress and text reveal are illustrations. No streaming timing is inferred. The one-PC llama.cpp measurement below the player used a different prompt.

## Run the JavaScript simulation locally

Use Node.js 22. No npm dependencies or build step are required.

```sh
node --test
node demo.mjs --preset split --out split-01
node demo.mjs --preset remote
node demo.mjs --preset jitter
node measure.mjs --fixture
```

Use a fresh output directory. The split example writes a simulation report, a Dora descriptor, a topology lock and Mesh TOML. The configuration uses dynamic Dora nodes, placeholder model IDs and synthetic peers. The export format was checked with Dora v1.2.0 and Mesh-LLM v0.81.0.

```sh
dora validate --offline split-01/pinned.yml
mesh-llm config validate --config-path split-01/mesh.toml --json
```

| Preset | Expected decision |
| --- | --- |
| `split` | Neither 12 nor 16 GiB fits 20 GiB. Plan 4 layers near and 16 far. |
| `remote` | A 10 GiB job goes to the idle remote machine. |
| `jitter` | Delay spikes move the selected path to Wi-Fi. At its modeled bandwidth, the same job stays near. |
| `interrupted`, `down` | Losing one machine blocks the split before reservation. |
| `warm`, `mismatch` | Cancel before dispatch on warmup failure, or reject a reply from the wrong provider. |
| `migrate` | Place a small job near. For a subsequent checkpointable batch, restoring remotely saves an estimated 11 seconds. |

## Real inputs

```sh
node vendor/multi-nic-path-selector/capture.mjs probes.json
node demo.mjs --probes probes.json
node preflight.mjs --out host.json
```

The first command sends UDP packets over loopback with injected delays and drops. The last collects a local NVIDIA snapshot. The browser accepts the same files. Browser imports stay in the tab. New presets clear prior inputs. Snapshots are offline samples, and the operator must check freshness and confirm that the two files represent distinct machines. See [HARDWARE.md](HARDWARE.md) for LAN capture and live streaming.

## Earlier Node.js CPU experiment

```sh
node cpu-lab.mjs /path/to/llama-server /path/to/stories15M-q4_0.gguf
```

The runner starts two CPU processes bound to loopback. Each runs one calibration of eight tokens, in sequence. The planner estimates a 24-token request from the observed wall time plus 16 more decode steps. It dispatches one complete request to the selected worker. The runner stops the processes it started.

On one Windows x64 machine, all five runs selected two threads over one. The warm final requests generated 24 tokens in 18.804, 16.715, 20.069, 21.289 and 19.496 ms. Median wall time was **19.496 ms**, including loopback HTTP and excluding startup, model loading and calibration. The prompt was `Once upon a time`. The [records](evidence.mjs) store two projections and one actual time per run. Only the chosen worker received the final request, so this sample cannot quantify speedup or validate the counterfactual.

Reproduction inputs are external and are not redistributed.

- [llama.cpp b13418](https://github.com/ggml-org/llama.cpp/releases/tag/b13418) Windows CPU x64 ZIP, SHA-256 `04e64b1c07fb7ef70a332fcb6ed44accbc444ef56600b3b4046cfdbf870d36b9`
- [stories15M-q4_0.gguf](https://huggingface.co/ggml-org/models-moved/tree/499bc8821c6b12b4e53c5bffcb21ec206f212d81/tinyllamas), SHA-256 `66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739`

## Modeling limits

- Each synthetic layer consumes 1 GiB. Real layer sizes, KV cache, workspace and GPU kernels depend on the model and runtime. The whole-model planner gets first choice. Split planning runs only if no eligible machine fits. This is a heuristic, with no global optimality guarantee.
- Stage timing covers modeled stage work and boundary transfer. Whole-request timing also includes client traffic and queueing. The two numbers answer different questions.
- RTT and missed probes drive path selection. Throughput remains an assumption. A relay is an input path, with no discovery or arbitrary multi-hop routing. Transport retransmissions, interference and changing contention are not simulated in detail.
- Migration compares a separate checkpointable workload. It moves no KV cache. Desktop load, power and disk policy inputs are illustrative. Always obtain permission from host owners before a real trial.
- The Mesh fixture checks the HTTP contract locally. The optional live probe does not provision a cluster. Seeing a provider ID or aggregate stage counters alone cannot establish physical host count or GPU execution.
