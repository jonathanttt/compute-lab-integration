# Run Rust and llama.cpp on one PC

[Batch replay](https://jonathanttt.github.io/compute-lab-integration/) · [Single-request replay](https://jonathanttt.github.io/compute-lab-integration/#real) · [Controller](src/main.rs) · [Scheduler](src/scheduler.rs) · [Worker](src/backend.rs)

## Windows x64 quick start

Run these commands from the repository root in PowerShell. A fresh checkout needs stable Rust with Cargo and a working linker. If you already have a trusted build of `compute-lab.exe`, pass its path via `-Runner` or place it under `target\release`. The script builds a missing binary using Cargo. Rebuild after source changes.

```powershell
.\run-cpu.ps1 -Batch
# For the earlier one-request experiment, run this separately
.\run-cpu.ps1
```

The launcher downloads the [llama.cpp b13418 Windows CPU build](https://github.com/ggml-org/llama.cpp/releases/tag/b13418) and [Qwen2.5 0.5B Instruct Q4_K_M](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67). It checks the pinned SHA-256 values in [run-cpu.ps1](run-cpu.ps1) before use. Each default run downloads about 519 MB and cleans up the temporary files on normal exit. Download and build time are outside the reported timings.

In the [web player](https://jonathanttt.github.io/compute-lab-integration/), choose **匯入批次 JSON** for a batch or **單筆實測** then **匯入 Rust 報告 JSON** for a single request. Open the new file from `reports`. The browser recalculates decisions and checks report consistency. It cannot authenticate who created an imported report.

**Privacy** — reports contain the entire prompt and response. Keep private reports on your machine. The browser reads files locally. Only public fixtures are included in the repository.

## Batch experiment

[Batch controller](src/batch.rs) · [Worker pool](src/pool.rs) · [Admission](src/policy.rs) · [Paired comparison](src/comparison.rs) · [Saved run](batch-sample.mjs)

Use the pinned Qwen build for these fixed fixtures. The batch rejects custom prompts. The direct CLI is `compute-lab batch --server PATH --model PATH --out NEW.json`. To reuse trusted local artifacts with the launcher, add `-Server .\private\llama-server.exe -Model .\private\model.gguf` to the batch command.

1. The controller starts A (two threads) and B (six threads) once. Both stay loaded for this run. Each gets eight health probes and one calibration. A lane accepts up to 64 outstanding jobs and runs one at a time.
2. The controller records a prediction from calibration before each pair. It sends each public task twice to each worker in opposite orders, with no overlap. The tasks are a meeting question and two counting exercises. Limits are 24, 48 and 96 tokens. The runner checks for the expected meeting keywords, exact counting sequences and a normal stop. A rejected fixture aborts the run. Matching full text and token counts are required to include a pair in the speed comparison.
3. Regret is the selected worker's measured warm HTTP time minus the faster time. A strictly positive value counts as a wrong choice. The projection assumes A is ready, B needs setup once, and future work is serial with the same mix. It excludes queueing and network transport. The first strict win is floor((B load + calibration) / mean warm savings) + 1 requests. Nonpositive savings give no break-even point.
4. A separate burst sends six jobs. Three arrive together, one on the first completion and two at or after the projected foreground return. The controller reserves the winner immediately, updates the queue on a real completion notice, and retains overdue reservations. Work already running drains on its current worker. The end of the run shuts down both workers.

**Foreground scenario.** Five synthetic idle durations are 1.75, 1.45, 1.65, 1.85 and 1.55 times B's short estimate. The median gives the cutoff, with median minus minimum as a guard. A new request that might overrun this guard stays off B. The controller does not inspect desktop activity, learn a real user's routine, guarantee a deadline, move a KV cache or unload B before the batch ends.

| Saved serial comparisons | A mean HTTP | B mean HTTP | First projected win for B |
| --- | ---: | ---: | ---: |
| Short · 14 tokens | 795.0 ms | 356.6 ms | 3 requests |
| Medium · 30 tokens | 1266.6 ms | 547.7 ms | 2 requests |
| Long · 70 tokens | 2128.4 ms | 1021.1 ms | 1 request |

With 940.4 ms additional setup and 754.9 ms average savings, the mixed projection crosses over at two requests. The six paired decisions had zero wrong choices on this run. In the burst, B finished its one job at 444.2 ms ahead of the synthetic 702.5 ms cutoff. A processed the other five. Burst duration was 5.38 s and the complete experiment took 20.34 s. Both lanes share one CPU. Repeating three fixtures does not establish performance on other prompts or two physical hosts.

## Reuse local files or change the question

With a built controller and trusted local artifacts, these runs work offline. Use a small single-file chat GGUF supported by the server build. The fixed calibration prompt requires at least two generated tokens. The server must provide the same model identity and timing fields as b13418.

```powershell
.\run-cpu.ps1 -Server .\private\llama-server.exe -Model .\private\model.gguf
'請只用一行回答：誰要交什麼？小美需要在週四前提交整合測試報告。' | Set-Content -Encoding UTF8 .\private\task.txt
.\run-cpu.ps1 -Server .\private\llama-server.exe -Model .\private\model.gguf -PromptFile .\private\task.txt
```

The prompt file is UTF-8, limited to 1,536 bytes. The CLI accepts the same inputs directly. It prints progress to stderr and JSON to stdout. An optional output file must be new.

```powershell
cargo build --release --locked
.\target\release\compute-lab.exe cpu --server .\private\llama-server.exe --model .\private\model.gguf --out run-01.json
```

## Single-request experiment

1. Rust accepts one task, caps generation at 64 tokens and hashes the GGUF.
2. It starts two local C++ processes in sequence. A uses two CPU threads and B uses six. Both load the complete model with GPU offload disabled. Each binds a separate loopback port. Rust verifies the model path and per-process alias.
3. It alternates eight HTTP health checks per worker. The margin is nearest-rank p95 minus p50 on successful requests. With eight successes, p95 is the maximum. A missed check means an HTTP failure. This measurement says nothing about Wi-Fi packet loss.
4. Each worker separately generates up to 16 tokens of a counting task. Calibration measures warm HTTP time and model decode time with prompt caching disabled.
5. Rust estimates a 64-token completion using the formula below. The first token comes from prompt processing. A tie goes to A. The experiment requires both workers to qualify. Two missed checks on either side or an unusable calibration abort the comparison.
6. Only the winner receives the actual user prompt over the local chat completions endpoint.
7. Rust checks the model alias, assistant role, token counts, timings, nonempty text and stop reason. A truncated answer fails the run. These checks cannot establish semantic correctness.
8. Rust stops and waits for both processes before reporting success. A Windows job object also terminates attached children on parent exit.

```text
estimated_ms = calibration_wall_ms
             + (64 - calibration_tokens) * decode_ms / (calibration_tokens - 1)
             + (p95_ms - p50_ms)
```

| Saved CPU run | A · 2 threads | B · 6 threads |
| --- | ---: | ---: |
| Calibration wall time | 867.8 ms | 401.4 ms |
| Estimated warm time at 64 tokens | 2469.2 ms | 1148.8 ms |
| Actual final request | No dispatch | 440.3 ms for 14 tokens |

The final answer ended early with `stop`. Its 440.3 ms includes 238.0 ms processing the input and 199.9 ms decoding. The 4.49 s total runs from model hashing through shutdown. Both candidates share the same CPU and memory. One calibration per profile and a single dispatched request cannot measure the speedup over the unchosen worker. Prompt length, other processes and thermal state affect subsequent runs.

## Validate and extend

```powershell
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
node --test
node check-plan.mjs .\target\release\compute-lab.exe
$env:LAB_SERVER = (Resolve-Path .\private\llama-server.exe).Path
$env:LAB_GGUF = (Resolve-Path .\private\model.gguf).Path
cargo test --locked --release -- --include-ignored --nocapture --test-threads=1
```

The optional live test runs the actual server. The other tests require no model. The separate `compute-lab plan` command reads a JSON object with `job` and `workers` from stdin. [check-plan.mjs](check-plan.mjs) compares its output against experiment 5 for 12 plans and seven invalid inputs. The CPU route ranks by measured local costs, without injecting synthetic VRAM, bandwidth or queue values.

## Moving to two PCs

The [dual-host simulation](https://jonathanttt.github.io/compute-lab-integration/#sim) still covers all eight MVPs. The CPU path exercises latency measurement, whole-request selection and response checks. It runs without Dora, Mesh-LLM, cross-host transfers, foreground sensing, model sharding or live migration.

For the next trial, use the [two-PC guide](HARDWARE.md) to collect separate GPU snapshots and LAN probes. First run a whole-model request on each machine independently and retain per-host GPU evidence. Compare a measured single-host baseline with an actual partitioned run only after both hosts report active stages for the same request. The Rust CPU launcher deliberately binds to loopback and does not provision remote GPU workers.
