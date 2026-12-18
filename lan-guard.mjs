// Two-host LAN llama.cpp dispatcher and worker-side Lease + Fencing HTTP guard.
// Uses direct node:http requests (agent: false) so private LAN peers are never
// routed through corporate HTTP_PROXY / NODE_USE_ENV_PROXY, and supports both
// explicit IPv4 { host, port } and local IPC { socketPath } endpoints.
import { createServer, request as httpRequest } from "node:http";
import { pathToFileURL } from "node:url";
import { LeaseGuard } from "./lease-guard.mjs";

export { LeaseGuard };

const DEFAULT_PROMPT = "Once upon a time";
const DEFAULT_CALIBRATION_TOKENS = 8;
const DEFAULT_FINAL_TOKENS = 24;
const DEFAULT_PROBE_ROUNDS = 4;

export class LanError extends Error {
  constructor(code, worker = null, detail = null) {
    super(code);
    this.code = code;
    this.worker = worker;
    if (detail !== null) this.detail = detail;
  }
}

function finiteNonNegative(value, name, positive = false) {
  if (!Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    throw new RangeError(`Invalid ${name}`);
  }
}

export function isExplicitIpv4(host) {
  if (typeof host !== "string") return false;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every(part => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

function isLocalControlSocket(socket) {
  const addr = socket?.remoteAddress;
  // IPC / Named Pipe sockets have undefined remoteAddress and are local to the OS host.
  return addr === undefined ||
    addr === "127.0.0.1" ||
    addr === "::1" ||
    addr === "::ffff:127.0.0.1";
}

function validTarget(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.socketPath === "string" && entry.socketPath.trim()) {
    return entry.host === undefined && entry.port === undefined;
  }
  return isExplicitIpv4(entry.host) &&
    Number.isInteger(entry.port) &&
    entry.port >= 1 &&
    entry.port <= 65535;
}

function endpointKey(entry) {
  return entry.socketPath ? `ipc:${entry.socketPath}` : `${entry.host}:${entry.port}`;
}

export function normalizeEndpoints(endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length < 1 || endpoints.length > 8) {
    throw new LanError("INVALID_ENDPOINTS");
  }
  const ids = new Set();
  const targets = new Set();
  return endpoints.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new LanError("INVALID_ENDPOINTS");
    const id = typeof entry.id === "string" && entry.id.trim()
      ? entry.id.trim()
      : ["near", "far", `peer-${index + 1}`][Math.min(index, 2)];
    if (!validTarget(entry)) throw new LanError("INVALID_ENDPOINTS", id);
    const key = endpointKey(entry);
    if (ids.has(id) || targets.has(key)) throw new LanError("DUPLICATE_ENDPOINT", id);
    ids.add(id);
    targets.add(key);
    return entry.socketPath
      ? { id, socketPath: entry.socketPath.trim() }
      : { id, host: entry.host, port: entry.port };
  });
}

// Direct counterpart of src/scheduler.rs::assess using nearest-rank P95.
export function assessWorker({
  samples,
  wallMs,
  decodeMs,
  calibrationTokens = DEFAULT_CALIBRATION_TOKENS,
  finalTokens = DEFAULT_FINAL_TOKENS,
}) {
  if (!Array.isArray(samples)) throw new RangeError("Invalid samples");
  if (!Number.isInteger(calibrationTokens) || calibrationTokens < 2 ||
      !Number.isInteger(finalTokens) || finalTokens < calibrationTokens) {
    throw new RangeError("Need at least 2 calibration tokens and finalTokens >= calibrationTokens");
  }
  finiteNonNegative(wallMs, "wallMs", true);
  finiteNonNegative(decodeMs, "decodeMs", true);

  const good = [];
  let misses = 0;
  for (const sample of samples) {
    if (sample === null || sample === undefined) {
      misses += 1;
    } else {
      finiteNonNegative(sample, "healthRttMs", false);
      good.push(sample);
    }
  }
  if (good.length < 2 || misses > 1) {
    throw new LanError("UNRELIABLE_PROBES", null, { ok: good.length, misses });
  }
  good.sort((a, b) => a - b);
  const p95Ms = good[good.length - Math.floor(good.length / 20) - 1];
  const p50Ms = good[Math.floor((good.length - 1) / 2)];
  const jitterMs = p95Ms - p50Ms;
  const perTokenMs = decodeMs / (calibrationTokens - 1);
  const estimatedMs = wallMs + (finalTokens - calibrationTokens) * perTokenMs + jitterMs;
  finiteNonNegative(estimatedMs, "estimatedMs", true);
  return { p50Ms, p95Ms, jitterMs, misses, perTokenMs, estimatedMs };
}

async function readJsonBody(req, maxBytes = 1_048_576) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new LanError("PAYLOAD_TOO_LARGE");
    chunks.push(chunk);
  }
  if (!size) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LanError("INVALID_JSON");
  }
  return parsed;
}

export function requestJson(
  target,
  reqPath,
  { method = "GET", headers = {}, body, timeoutMs = 30000, signal } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LanError("ABORTED"));
    const start = performance.now();
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const reqHeaders = payload
      ? {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          ...headers,
        }
      : { ...headers };

    const conn = target.socketPath
      ? { socketPath: target.socketPath }
      : { host: target.host, port: target.port };

    let timedOut = false;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(val);
    };

    const req = httpRequest(
      { ...conn, path: reqPath, method, headers: reqHeaders, agent: false },
      res => {
        const contentType = String(res.headers["content-type"] ?? "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        res.on("error", () => finish(new LanError("TRANSPORT_FAILURE")));
        if (contentType !== "application/json") {
          res.on("end", () => finish(null, {
            status: res.statusCode ?? 0, contentType, body: null, wallMs: performance.now() - start,
          }));
          res.resume();
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", chunk => {
          total += chunk.length;
          if (total > 2_097_152) {
            req.destroy();
            finish(new LanError("PAYLOAD_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const wallMs = performance.now() - start;
          try {
            const text = Buffer.concat(chunks).toString("utf8");
            const parsed = text ? JSON.parse(text) : null;
            finish(null, { status: res.statusCode ?? 0, contentType, body: parsed, wallMs });
          } catch {
            finish(new LanError("INVALID_JSON"));
          }
        });
      },
    );

    const onAbort = () => {
      req.destroy();
      finish(new LanError("ABORTED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy();
      finish(new LanError("TIMEOUT"));
    }, timeoutMs);

    req.on("error", () => {
      finish(new LanError(timedOut ? "TIMEOUT" : signal?.aborted ? "ABORTED" : "TRANSPORT_FAILURE"));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function sanitizeModelName(modelPathOrName) {
  if (typeof modelPathOrName !== "string" || !modelPathOrName.trim()) return null;
  const base = modelPathOrName.trim().split(/[\\/]/).at(-1);
  return base || null;
}

// HTTP sidecar wrapping a local llama-server with LeaseGuard enforcement and
// private path scrubbing so a worker can safely lend capacity on a private LAN.
export function createGuardServer({
  upstream,
  capacityGiB = 24,
  slotGiB = 16,
  leaseMs = 300,
  guardMs = 100,
  timeoutMs = 30000,
  now,
} = {}) {
  if (!validTarget(upstream)) {
    throw new LanError("INVALID_UPSTREAM");
  }
  const guard = new LeaseGuard({ capacityGiB, slotGiB, leaseMs, guardMs, now });

  const server = createServer(async (req, res) => {
    const send = (statusCode, payload) => {
      if (res.writableEnded) return;
      res.statusCode = statusCode;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(payload));
    };

    try {
      if (req.method === "GET" && req.url === "/health") {
        const up = await requestJson(upstream, "/health", { timeoutMs });
        if (up.status >= 300 && up.status < 400) {
          return send(up.status, { error: `HTTP_${up.status}` });
        }
        if (up.status !== 200 || !up.body || typeof up.body.status !== "string") {
          return send(502, { error: "UPSTREAM_BAD_HEALTH" });
        }
        return send(200, { status: up.body.status, guard: guard.status() });
      }

      if (req.method === "GET" && req.url === "/props") {
        const up = await requestJson(upstream, "/props", { timeoutMs });
        if (up.status !== 200 || !up.body) return send(502, { error: "UPSTREAM_BAD_PROPS" });
        const model = sanitizeModelName(up.body.model ?? up.body.model_path);
        if (!model) return send(502, { error: "MISSING_MODEL" });
        return send(200, { model, guard: guard.status() });
      }

      if (req.method === "POST" && req.url === "/foreground") {
        if (!isLocalControlSocket(req.socket)) {
          return send(403, { error: "LOCAL_ONLY" });
        }
        const body = await readJsonBody(req);
        const state = guard.setForeground(Boolean(body.active), {
          foregroundAtMs: body.foregroundAtMs ?? null,
        });
        return send(200, { guard: state });
      }

      if (req.method === "POST" && req.url === "/lease/acquire") {
        const body = await readJsonBody(req);
        const grant = guard.acquire({
          estimatedServiceMs: body.estimatedServiceMs ?? 0,
          clientId: body.clientId ?? null,
        });
        if (!grant.ok) return send(grant.status, { error: grant.code, guard: guard.status() });
        return send(200, {
          leaseId: grant.leaseId,
          slotIndex: grant.slotIndex,
          token: grant.token,
          leaseMs: grant.leaseMs,
        });
      }

      if (req.method === "POST" && req.url === "/lease/release") {
        const body = await readJsonBody(req);
        const released = guard.release({
          leaseId: body.leaseId,
          slotIndex: body.slotIndex,
          token: body.token,
        });
        return send(200, { released, guard: guard.status() });
      }

      if (req.method === "POST" && req.url === "/completion") {
        const rawLeaseId = req.headers["x-lease-id"];
        const rawSlot = req.headers["x-slot-index"];
        const rawToken = req.headers["x-fencing-token"];
        const leaseId = typeof rawLeaseId === "string" ? rawLeaseId : "";
        const slotIndex = typeof rawSlot === "string" && /^(?:0|[1-9][0-9]*)$/.test(rawSlot)
          ? Number(rawSlot)
          : -1;
        const token = typeof rawToken === "string" && /^[1-9][0-9]*$/.test(rawToken)
          ? Number(rawToken)
          : 0;
        const body = await readJsonBody(req);

        const check = guard.start({ leaseId, slotIndex, token });
        if (!check.ok) {
          return send(check.status, {
            error: check.code,
            ...(check.seenToken !== undefined && { seenToken: check.seenToken }),
          });
        }

        // A disconnected caller cannot confirm that the upstream job stopped.
        // Keep the slot until the worker request settles or reaches its timeout.
        let succeeded = false;
        try {
          const up = await requestJson(upstream, "/completion", {
            method: "POST",
            body: { ...body, stream: false },
            timeoutMs,
          });
          if (up.status !== 200 || !up.body || typeof up.body !== "object") {
            return send(up.status >= 400 ? up.status : 502, { error: `HTTP_${up.status}` });
          }
          const timings = {};
          for (const key of [
            "prompt_n", "prompt_ms", "prompt_per_token_ms", "prompt_per_second",
            "predicted_n", "predicted_ms", "predicted_per_token_ms", "predicted_per_second",
          ]) {
            const val = up.body.timings?.[key];
            if (Number.isFinite(val) && val >= 0) timings[key] = val;
          }
          succeeded = true;
          return send(200, {
            content: up.body.content,
            tokens_predicted: up.body.tokens_predicted,
            stop: up.body.stop ?? true,
            truncated: up.body.truncated ?? false,
            timings,
          });
        } finally {
          guard.finish({ leaseId, slotIndex, token }, succeeded);
        }
      }

      return send(404, { error: "NOT_FOUND" });
    } catch (err) {
      const code = err instanceof LanError
        ? err.code
        : err instanceof SyntaxError
          ? "INVALID_JSON"
          : err instanceof RangeError
            ? "INVALID_RANGE"
            : "INTERNAL_ERROR";
      const status = code === "INVALID_JSON" || code === "INVALID_RANGE" ? 400
        : code === "PAYLOAD_TOO_LARGE" ? 413
        : code === "TIMEOUT" ? 504
        : 502;
      return send(status, { error: code });
    }
  });

  return { server, guard };
}

function validateCompletionPayload(body, expectedTokens, isCalibration, workerId) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.error) {
    throw new LanError("INVALID_RESPONSE", workerId);
  }
  const { content, tokens_predicted: tokens } = body;
  if (typeof content !== "string" || !content.trim() ||
      body.truncated === true || body.stop === false ||
      !Number.isInteger(tokens) || tokens < 1 || tokens > expectedTokens ||
      (isCalibration && tokens !== expectedTokens)) {
    throw new LanError("INVALID_COMPLETION", workerId);
  }
  const timings = {};
  for (const key of [
    "prompt_n", "prompt_ms", "prompt_per_token_ms", "prompt_per_second",
    "predicted_n", "predicted_ms", "predicted_per_token_ms", "predicted_per_second",
  ]) {
    const value = body.timings?.[key];
    if (Number.isFinite(value) && value >= 0) timings[key] = value;
  }
  if (timings.predicted_ms === undefined ||
      (body.timings?.predicted_n !== undefined && body.timings.predicted_n !== tokens)) {
    throw new LanError("INVALID_TIMINGS", workerId);
  }
  return { content, tokens_predicted: tokens, timings };
}

async function runGuardedCompletion(
  worker,
  nPredict,
  prompt,
  isCalibration,
  requireLease,
  estimatedServiceMs,
  timeoutMs,
) {
  let grant = null;
  if (requireLease) {
    const leaseRes = await requestJson(worker, "/lease/acquire", {
      method: "POST",
      body: { estimatedServiceMs, clientId: "lan-dispatch" },
      timeoutMs,
    });
    if (leaseRes.status !== 200) {
      const code = leaseRes.body?.error ?? `HTTP_${leaseRes.status}`;
      if (leaseRes.status === 409 || leaseRes.status === 429) {
        return { admitted: false, reason: code, status: leaseRes.status };
      }
      throw new LanError(code, worker.id);
    }
    grant = leaseRes.body;
    if (!grant || typeof grant.leaseId !== "string" ||
        !Number.isInteger(grant.slotIndex) || !Number.isInteger(grant.token)) {
      throw new LanError("INVALID_LEASE_GRANT", worker.id);
    }
  }

  const requestBody = {
    prompt,
    temperature: 0,
    stream: false,
    n_predict: nPredict,
    cache_prompt: false,
    ignore_eos: isCalibration,
  };
  const headers = grant
    ? {
        "x-lease-id": grant.leaseId,
        "x-slot-index": String(grant.slotIndex),
        "x-fencing-token": String(grant.token),
      }
    : {};

  try {
    const comp = await requestJson(worker, "/completion", {
      method: "POST",
      headers,
      body: requestBody,
      timeoutMs,
    });
    if (comp.status !== 200) {
      const code = comp.body?.error ?? `HTTP_${comp.status}`;
      // Only these guard responses prove that execution never began.
      if (grant && comp.status === 409 && ["LEASE_EXPIRED", "STALE_TOKEN", "DRAIN"].includes(code)) {
        return { admitted: false, reason: code, status: comp.status };
      }
      throw new LanError(code, worker.id);
    }
    if (comp.contentType !== "application/json") {
      throw new LanError("EXPECTED_JSON", worker.id);
    }
    const checked = validateCompletionPayload(
      comp.body,
      nPredict,
      isCalibration,
      worker.id,
    );
    return {
      admitted: true,
      lease: grant ? { slotIndex: grant.slotIndex, token: grant.token } : null,
      completion: { ...checked, wallMs: comp.wallMs },
    };
  } catch (err) {
    if (grant) {
      await requestJson(worker, "/lease/release", {
        method: "POST",
        body: { leaseId: grant.leaseId, slotIndex: grant.slotIndex, token: grant.token },
        timeoutMs: Math.min(timeoutMs, 2000),
      }).catch(() => {});
    }
    if (err instanceof LanError) {
      err.worker ??= worker.id;
      throw err;
    }
    throw new LanError("INTERNAL_ERROR", worker.id);
  }
}

export async function runLanDispatch({
  endpoints,
  prompt = DEFAULT_PROMPT,
  calibrationTokens = DEFAULT_CALIBRATION_TOKENS,
  finalTokens = DEFAULT_FINAL_TOKENS,
  probeRounds = DEFAULT_PROBE_ROUNDS,
  requireLease = true,
  prefer,
  timeoutMs = 30000,
} = {}) {
  const workers = normalizeEndpoints(endpoints);
  if (prefer !== undefined && !workers.some(w => w.id === prefer)) {
    throw new LanError("INVALID_PREFERENCE");
  }
  if (!Number.isInteger(probeRounds) || probeRounds < 2 || probeRounds > 32) {
    throw new LanError("INVALID_PROBE_ROUNDS");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) {
    throw new LanError("INVALID_TIMEOUT");
  }
  if (!Number.isInteger(calibrationTokens) || calibrationTokens < 2 ||
      !Number.isInteger(finalTokens) || finalTokens < calibrationTokens) {
    throw new LanError("INVALID_TOKEN_BUDGET");
  }

  let expectedModel = null;
  for (const worker of workers) {
    worker.samples = [];
    worker.blockers = [];
    let lastGuard = null;

    for (let r = 0; r < probeRounds; r += 1) {
      try {
        const health = await requestJson(worker, "/health", { timeoutMs });
        if (health.status >= 300 && health.status < 400) {
          throw new LanError(`HTTP_${health.status}`, worker.id);
        }
        if (health.status === 200 && health.contentType === "application/json" &&
            health.body?.status === "ok") {
          worker.samples.push(health.wallMs);
          if (health.body.guard) lastGuard = health.body.guard;
        } else if (health.status === 200 && health.body?.status && health.body.status !== "ok") {
          worker.blockers.push("NOT_READY");
          break;
        } else {
          worker.samples.push(null);
        }
      } catch (err) {
        if (err instanceof LanError && err.code.startsWith("HTTP_3")) throw err;
        worker.samples.push(null);
      }
    }

    const goodProbes = worker.samples.filter(ms => ms !== null).length;
    if (!worker.blockers.length && (goodProbes < 2 || probeRounds - goodProbes > 1)) {
      worker.blockers.push("UNRELIABLE_PROBES");
    }
    if (worker.blockers.length === 0) {
      const props = await requestJson(worker, "/props", { timeoutMs }).catch(err => {
        if (err instanceof LanError) err.worker ??= worker.id;
        throw err;
      });
      if (props.status !== 200 || props.contentType !== "application/json" || !props.body) {
        throw new LanError(`HTTP_${props.status}`, worker.id);
      }
      const model = sanitizeModelName(props.body.model ?? props.body.model_path);
      if (!model) throw new LanError("MISSING_MODEL", worker.id);
      if (expectedModel !== null && model !== expectedModel) {
        throw new LanError("MODEL_MISMATCH", worker.id);
      }
      expectedModel = model;
      worker.model = model;
      if (props.body.guard) lastGuard = props.body.guard;
    }

    worker.guard = lastGuard;
    if (lastGuard?.foreground) worker.blockers.push("FOREGROUND");
    else if (lastGuard && lastGuard.freeSlots < 1) worker.blockers.push("NO_SLOT");
  }

  const estimatedMs = {};
  for (const worker of workers) {
    if (worker.blockers.length > 0) continue;
    const cal = await runGuardedCompletion(
      worker,
      calibrationTokens,
      prompt,
      true,
      requireLease,
      0,
      timeoutMs,
    );
    if (!cal.admitted) {
      worker.blockers.push(cal.reason);
      continue;
    }
    const { wallMs, timings, tokens_predicted: tokensPredicted } = cal.completion;
    const decodeMs = timings.predicted_ms;
    try {
      const score = assessWorker({
        samples: worker.samples,
        wallMs,
        decodeMs,
        calibrationTokens,
        finalTokens,
      });
      worker.calibration = { wallMs, tokensPredicted, timings, ...score };
      estimatedMs[worker.id] = score.estimatedMs;
    } catch (err) {
      if (err instanceof LanError) {
        err.worker = worker.id;
        if (workers.length === 1 || prefer === worker.id) throw err;
        worker.blockers.push(err.code);
      } else {
        throw err;
      }
    }
  }

  const eligible = workers
    .filter(w => w.blockers.length === 0 && Number.isFinite(estimatedMs[w.id]))
    .sort((a, b) => estimatedMs[a.id] - estimatedMs[b.id]);

  if (eligible.length === 0) {
    const primaryBlocker = workers[0]?.blockers[0] ?? "NO_ELIGIBLE_WORKER";
    throw new LanError(primaryBlocker, workers[0]?.id ?? null);
  }

  const recommended = eligible[0].id;
  let candidates = eligible;
  if (prefer !== undefined) {
    const forcedWorker = workers.find(w => w.id === prefer);
    if (!forcedWorker || forcedWorker.blockers.length > 0) {
      throw new LanError(forcedWorker?.blockers[0] ?? "WORKER_BLOCKED", prefer);
    }
    candidates = [forcedWorker];
  }

  const attempts = [];
  for (const candidate of candidates) {
    const estService = estimatedMs[candidate.id] ?? 0;
    const outcome = await runGuardedCompletion(
      candidate,
      finalTokens,
      prompt,
      false,
      requireLease,
      estService,
      timeoutMs,
    );
    if (outcome.admitted) {
      attempts.push({ worker: candidate.id, admitted: true, lease: outcome.lease });
      const distinctHosts = new Set(workers.map(w => w.host ?? "ipc")).size;
      return {
        mode: requireLease ? "llama.cpp-lan-guarded" : "llama.cpp-lan",
        deployment: distinctHosts > 1 ? "multi-host-lan" : "one-host",
        model: expectedModel,
        workers: workers.map(w => ({
          id: w.id,
          endpoint: w.socketPath ? "local-ipc" : `${w.host}:${w.port}`,
          blockers: w.blockers,
          calibration: w.calibration ?? null,
        })),
        estimatedMs,
        recommended,
        selected: candidate.id,
        forced: prefer !== undefined,
        retargeted: attempts.length > 1,
        attempts,
        completion: outcome.completion,
      };
    }
    attempts.push({ worker: candidate.id, admitted: false, reason: outcome.reason });
    if (prefer !== undefined) {
      throw new LanError(outcome.reason, prefer);
    }
  }

  const last = attempts.at(-1);
  throw new LanError(last?.reason ?? "ALL_WORKERS_CONTENDED", last?.worker ?? null, { attempts });
}

export function parseEndpointList(spec) {
  if (typeof spec !== "string" || !spec.trim()) throw new LanError("INVALID_ENDPOINTS");
  return spec.split(",").map((item, idx) => {
    const trimmed = item.trim();
    const eq = trimmed.indexOf("=");
    const id = eq > 0 ? trimmed.slice(0, eq) : ["near", "far", `peer-${idx + 1}`][Math.min(idx, 2)];
    const target = eq > 0 ? trimmed.slice(eq + 1) : trimmed;
    const colon = target.lastIndexOf(":");
    if (colon <= 0) throw new LanError("INVALID_ENDPOINTS", id);
    const host = target.slice(0, colon);
    const portStr = target.slice(colon + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(portStr)) throw new LanError("INVALID_ENDPOINTS", id);
    return { id, host, port: Number(portStr) };
  });
}

function parseCli(args) {
  if (args[0] === "--guard") {
    let upstream = null, listen = { host: "127.0.0.1", port: 8190 };
    let capacityGiB = 24, slotGiB = 16, leaseMs = 300;
    for (let i = 1; i < args.length; i += 2) {
      const flag = args[i], val = args[i + 1];
      if (!val) throw new LanError("USAGE");
      if (flag === "--upstream") [upstream] = parseEndpointList(`up=${val}`);
      else if (flag === "--listen") [listen] = parseEndpointList(`listen=${val}`);
      else if (flag === "--capacity-gib") capacityGiB = Number(val);
      else if (flag === "--slot-gib") slotGiB = Number(val);
      else if (flag === "--lease-ms") leaseMs = Number(val);
      else throw new LanError("USAGE");
    }
    if (!upstream) throw new LanError("USAGE");
    if (!validTarget(listen)) throw new LanError("INVALID_LISTEN");
    return { mode: "guard", upstream, listen, capacityGiB, slotGiB, leaseMs };
  }

  if (args[0] === "--endpoints") {
    const endpoints = parseEndpointList(args[1] ?? "");
    let prefer;
    let requireLease = true;
    for (let i = 2; i < args.length; i += 1) {
      if (args[i] === "--prefer") {
        prefer = args[++i];
        if (!prefer) throw new LanError("USAGE");
      } else if (args[i] === "--no-lease") {
        requireLease = false;
      } else {
        throw new LanError("USAGE");
      }
    }
    return { mode: "dispatch", endpoints, prefer, requireLease };
  }
  throw new LanError("USAGE");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const parsed = parseCli(process.argv.slice(2));
    if (parsed.mode === "guard") {
      const { server } = createGuardServer(parsed);
      server.listen(parsed.listen.port, parsed.listen.host, () => {
        const addr = server.address();
        console.log(JSON.stringify({
          status: "listening",
          listen: `${addr.address}:${addr.port}`,
          upstream: `${parsed.upstream.host}:${parsed.upstream.port}`,
          capacityGiB: parsed.capacityGiB,
          slotGiB: parsed.slotGiB,
          leaseMs: parsed.leaseMs,
        }));
      });
    } else {
      const out = await runLanDispatch(parsed);
      console.log(JSON.stringify(out, null, 2));
    }
  } catch (err) {
    const code = err instanceof LanError ? err.code : "INTERNAL_ERROR";
    console.error(JSON.stringify({ error: code, worker: err?.worker ?? null }));
    process.exitCode = 1;
  }
}
