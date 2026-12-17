// Direct, non-streaming llama.cpp server API. This runner does not launch
// servers. Both ports must refer to explicitly configured loopback workers.
import { pathToFileURL } from "node:url";
import { plan } from "./vendor/network-aware-placement/placement.mjs";

const ids = ["near", "far"];
const prompt = "Once upon a time";
const calibrationTokens = 8;
const finalTokens = 24;

class TrialError extends Error {
  constructor(message, worker) {
    super(message);
    this.worker = worker;
  }
}

async function exchange(worker, path, timeoutMs, payload) {
  const signal = AbortSignal.timeout(timeoutMs);
  const start = performance.now();
  try {
    const response = await fetch("http://127.0.0.1:" + worker.port + path, {
      signal, redirect: "manual", credentials: "omit",
      ...(payload && {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new TrialError("HTTP_" + response.status, worker.id);
    }
    if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      await response.body?.cancel();
      throw new TrialError("EXPECTED_JSON", worker.id);
    }
    const body = await response.json();
    if (!body || typeof body !== "object" || Array.isArray(body) || body.error)
      throw new TrialError("INVALID_RESPONSE", worker.id);
    return { body, wallMs: performance.now() - start };
  } catch (error) {
    if (error instanceof TrialError) throw error;
    const code = signal.aborted ? "TIMEOUT" : error instanceof SyntaxError ? "INVALID_JSON" : "TRANSPORT_FAILURE";
    throw new TrialError(code, worker.id);
  }
}

async function complete(worker, n, timeoutMs) {
  const request = {
    prompt, temperature: 0, stream: false, n_predict: n, cache_prompt: false,
    ignore_eos: n === calibrationTokens,
  };
  const { body, wallMs } = await exchange(worker, "/completion", timeoutMs, request);
  const { content, tokens_predicted: tokens } = body;
  if (typeof content !== "string" || !content.trim() || body.truncated === true ||
      body.stop === false || !Number.isInteger(tokens) || tokens < 1 || tokens > n ||
      (n === calibrationTokens && tokens !== n))
    throw new TrialError("INVALID_COMPLETION", worker.id);
  const timings = {};
  for (const key of ["prompt_n", "prompt_ms", "prompt_per_token_ms", "prompt_per_second",
                     "predicted_n", "predicted_ms", "predicted_per_token_ms", "predicted_per_second"]) {
    const value = body.timings?.[key];
    if (Number.isFinite(value) && value >= 0) timings[key] = value;
  }
  if (timings.predicted_ms === undefined ||
      (body.timings.predicted_n !== undefined && body.timings.predicted_n !== tokens))
    throw new TrialError("INVALID_TIMINGS", worker.id);
  return { content, tokens_predicted: tokens, timings, wallMs };
}

export async function runNative({ ports, prefer, timeoutMs = 30000 }) {
  if (!Array.isArray(ports) || ![1, 2].includes(ports.length) ||
      !Array.from(ports).every(p => Number.isInteger(p) && p >= 1 && p <= 65535) ||
      new Set(ports).size !== ports.length)
    throw new TrialError("INVALID_PORTS");
  if (prefer !== undefined && !ids.slice(0, ports.length).includes(prefer))
    throw new TrialError("INVALID_PREFERENCE");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000)
    throw new TrialError("INVALID_TIMEOUT");

  const workers = ports.map((port, i) => ({ id: ids[i], port }));
  let modelPath;
  for (const worker of workers) {
    const health = await exchange(worker, "/health", timeoutMs);
    if (health.body.status !== "ok") throw new TrialError("NOT_READY", worker.id);
    worker.healthMs = health.wallMs;
    const { body } = await exchange(worker, "/props", timeoutMs);
    if (typeof body.model_path !== "string" || !body.model_path.trim() ||
        !body.model_path.split(/[\\/]/).at(-1))
      throw new TrialError("MISSING_MODEL", worker.id);
    if (modelPath !== undefined && body.model_path !== modelPath)
      throw new TrialError("MODEL_MISMATCH", worker.id);
    modelPath = body.model_path;
  }

  // Sequential trials keep the two workers from competing for CPU during
  // calibration. Extrapolate decode only; the wall sample includes HTTP + prefill.
  const estimatedMs = {};
  for (const worker of workers) {
    const { wallMs, timings, tokens_predicted: tokensPredicted } =
      await complete(worker, calibrationTokens, timeoutMs);
    worker.calibration = { wallMs, tokensPredicted, timings };
    // Recent builds account for the first token during prompt evaluation.
    // Use the server's per-token decode time when it is available.
    const perToken = timings.predicted_per_token_ms ?? timings.predicted_ms / tokensPredicted;
    const estimate = wallMs + (finalTokens - tokensPredicted) * perToken;
    if (!Number.isFinite(estimate)) throw new TrialError("INVALID_TIMINGS", worker.id);
    estimatedMs[worker.id] = estimate;
  }

  // MVP 5 ranks full requests. One logical slot per preloaded worker keeps
  // the fit gate neutral. No VRAM, throughput or external RTT is inferred.
  const ranked = plan({ requiredGiB: 1, requestMB: 0, responseMB: 0 }, workers.map(w => ({
    id: w.id, trusted: true, capacityGiB: 1, upMbps: 1, downMbps: 1,
    rttMs: 0, queueMs: 0, coldMs: 0, computeMs: estimatedMs[w.id],
  })));
  const recommended = ranked.choices.aware;
  const selected = prefer ?? recommended;
  const completion = await complete(workers.find(w => w.id === selected), finalTokens, timeoutMs);
  return {
    mode: "llama.cpp-loopback", deployment: "one-host", backend: "unverified",
    model: modelPath.split(/[\\/]/).at(-1), workers, estimatedMs,
    recommended, selected, forced: prefer !== undefined, completion,
  };
}

function options(args) {
  if (![2, 4].includes(args.length) || args[0] !== "--ports" ||
      (args.length === 4 && args[2] !== "--prefer"))
    throw new TrialError("USAGE");
  const parts = args[1].split(",");
  if (parts.some(p => !/^[1-9][0-9]{0,4}$/.test(p))) throw new TrialError("INVALID_PORTS");
  return { ports: parts.map(Number), prefer: args[3] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await runNative(options(process.argv.slice(2))), null, 2));
  } catch (err) {
    const error = err instanceof TrialError ? err.message : "INTERNAL_ERROR";
    console.error(JSON.stringify({ error, worker: err.worker }));
    process.exitCode = 1;
  }
}
