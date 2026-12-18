import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  LeaseGuard,
  assessWorker,
  createGuardServer,
  isExplicitIpv4,
  normalizeEndpoints,
  parseEndpointList,
  requestJson,
  runLanDispatch,
} from "./lan-guard.mjs";

let pipeCounter = 0;
function nextIpcEndpoint(label) {
  pipeCounter += 1;
  return process.platform === "win32"
    ? { socketPath: `\\\\.\\pipe\\ac-guard-${process.pid}-${pipeCounter}-${label}` }
    : { socketPath: `/tmp/ac-guard-${process.pid}-${pipeCounter}-${label}.sock` };
}

async function fakeUpstream(t, {
  predictedMs = 4,
  modelPath = "C:\\Users\\private\\models\\stories.gguf",
  fault = null,
  onCompletion,
} = {}) {
  const calls = [];
  const ipc = nextIpcEndpoint("up");
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, path: req.url, body });

    if (fault === "redirect") {
      res.writeHead(302, { location: "/redirect-target" });
      return res.end();
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (req.url === "/health") {
      if (fault === "bad-health") res.statusCode = 503;
      return res.end(JSON.stringify({ status: fault === "loading" ? "loading" : "ok" }));
    }
    if (req.url === "/props") {
      return res.end(JSON.stringify({ model_path: modelPath, secret_host: "private-box" }));
    }
    if (req.url === "/completion") {
      await onCompletion?.(body);
      const n = body.n_predict;
      if (fault === "fail-final" && n === 24) {
        res.statusCode = 503;
        return res.end(JSON.stringify({ error: "BACKEND_OOM" }));
      }
      return res.end(JSON.stringify({
        content: "generated action item",
        tokens_predicted: n,
        stop: true,
        truncated: false,
        timings: {
          predicted_ms: predictedMs,
          predicted_n: n,
          internal_path: "C:\\private\\debug",
        },
      }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "NOT_FOUND" }));
  });
  server.listen(ipc.socketPath);
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { ...ipc, calls };
}

async function guardedWorker(t, upstreamOpts = {}, guardOpts = {}) {
  const up = await fakeUpstream(t, upstreamOpts);
  const ipc = nextIpcEndpoint("guard");
  const { server, guard } = createGuardServer({
    upstream: { socketPath: up.socketPath },
    ...guardOpts,
  });
  server.listen(ipc.socketPath);
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { socketPath: ipc.socketPath, guard, upstreamCalls: up.calls };
}

test("assessWorker matches Rust scheduler.rs nearest-rank P95 and decode extrapolation", () => {
  const stable = assessWorker({
    samples: [2, 2, 2],
    wallMs: 100,
    decodeMs: 70,
    calibrationTokens: 8,
    finalTokens: 24,
  });
  assert.equal(stable.estimatedMs, 260);
  assert.equal(stable.jitterMs, 0);

  const spiky = assessWorker({
    samples: [52, 2, null, 2],
    wallMs: 90,
    decodeMs: 70,
    calibrationTokens: 8,
    finalTokens: 24,
  });
  assert.equal(spiky.misses, 1);
  assert.equal(spiky.p95Ms, 52);
  assert.equal(spiky.jitterMs, 50);
  assert.equal(spiky.estimatedMs, 300);

  const twenty = Array.from({ length: 20 }, (_, i) => 20 - i);
  twenty.push(null);
  const rank = assessWorker({
    samples: twenty,
    wallMs: 80,
    decodeMs: 70,
    calibrationTokens: 8,
    finalTokens: 8,
  });
  assert.equal(rank.p95Ms, 19);
  assert.equal(rank.jitterMs, 9);
  assert.throws(() => assessWorker({
    samples: [1, null, null, 2],
    wallMs: 100,
    decodeMs: 70,
  }), /UNRELIABLE_PROBES/);
});

test("LeaseGuard blocks both superseded slot tokens (24 GiB) and expired un-reused slots (32 GiB)", () => {
  let clock = 0;
  const single = new LeaseGuard({ capacityGiB: 24, slotGiB: 16, leaseMs: 300, now: () => clock });
  clock = 10;
  const grantA1 = single.acquire({ clientId: "A" });
  assert.equal(grantA1.ok, true);
  assert.equal(grantA1.token, 1);

  clock = 20;
  assert.equal(single.acquire({ clientId: "M" }).code, "NO_SLOT");

  clock = 320;
  const grantM1 = single.acquire({ clientId: "M" });
  assert.equal(grantM1.ok, true);
  assert.equal(grantM1.slotIndex, 0);
  assert.equal(grantM1.token, 2);
  assert.equal(single.start(grantM1).ok, true);

  clock = 510;
  const lateA1 = single.start(grantA1);
  assert.equal(lateA1.ok, false);
  assert.equal(lateA1.code, "STALE_TOKEN");

  clock = 0;
  const dual = new LeaseGuard({ capacityGiB: 32, slotGiB: 16, leaseMs: 300, now: () => clock });
  clock = 10;
  const a = dual.acquire({ clientId: "A" });
  clock = 20;
  const m = dual.acquire({ clientId: "M" });
  assert.equal(a.slotIndex, 0);
  assert.equal(m.slotIndex, 1);
  clock = 30;
  assert.equal(dual.start(m).ok, true);

  clock = 510;
  const lateA2 = dual.start(a);
  assert.equal(lateA2.ok, false);
  assert.equal(lateA2.code, "LEASE_EXPIRED");
  assert.equal(dual.status().counters.expiredReclaimed, 1);
  assert.equal(dual.status().counters.expiredLeaseRejected, 1);
});

test("LeaseGuard enforces single-start idempotency, foreground drain, and immediate unstarted revocation", () => {
  let clock = 0;
  const guard = new LeaseGuard({
    capacityGiB: 32,
    slotGiB: 16,
    leaseMs: 300,
    guardMs: 100,
    now: () => clock,
  });

  clock = 10;
  const running = guard.acquire({ clientId: "M" });
  assert.equal(guard.start(running).ok, true);
  assert.equal(guard.start(running).code, "DUPLICATE_START");

  clock = 15;
  const queued = guard.acquire({ clientId: "A" });
  assert.equal(queued.ok, true);

  guard.setForeground(false, { foregroundAtMs: 200 });
  assert.equal(guard.acquire({ estimatedServiceMs: 120 }).code, "DRAIN");

  guard.setForeground(true);
  assert.equal(guard.status().startedSlots, 1);
  assert.equal(guard.status().freeSlots, 0);
  assert.equal(guard.start(queued).code, "LEASE_EXPIRED");
  assert.equal(guard.acquire({}).code, "FOREGROUND");
  assert.equal(guard.release(running, true), true);
  assert.equal(guard.status().counters.completed, 1);
});

test("scheduled foreground and drain are checked again when the command arrives", () => {
  let clock = 0;
  const guard = new LeaseGuard({ now: () => clock, guardMs: 10 });
  guard.setForeground(false, { foregroundAtMs: 100 });
  const late = guard.acquire({ estimatedServiceMs: 40 });
  clock = 51;
  assert.equal(guard.start(late).code, "DRAIN");
  assert.equal(guard.status().freeSlots, 1);
  const pending = guard.acquire();
  clock = 100;
  assert.equal(guard.status().foreground, true);
  assert.equal(guard.start(pending).ok, false);
  guard.setForeground(false);
  assert.equal(guard.start(pending).ok, false);
  assert.equal(guard.status().freeSlots, 1);
  assert.equal(guard.status().startedSlots, 0);
});

test("a client release cannot reissue a slot while the upstream completion is running", async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const worker = await guardedWorker(t, {
    onCompletion: () => { started.resolve(); return finish.promise; },
  }, { leaseMs: 10000 });
  const post = (path, body = {}, headers = {}) =>
    requestJson(worker, path, { method: "POST", body, headers, timeoutMs: 3000 });
  const { body: grant } = await post("/lease/acquire");
  const first = post("/completion", { n_predict: 8 }, {
    "x-lease-id": grant.leaseId,
    "x-slot-index": String(grant.slotIndex),
    "x-fencing-token": String(grant.token),
  });
  try {
    await Promise.race([started.promise, first.then(() => assert.fail("unexpected early response"))]);
    const release = await post("/lease/release", grant);
    const second = await post("/lease/acquire");
    assert.deepEqual([release.body.released, second.status, second.body.error], [false, 429, "NO_SLOT"]);
  } finally {
    finish.resolve();
    await first;
  }
  assert.equal(worker.guard.status().freeSlots, 1);
  assert.equal(worker.guard.status().counters.completed, 1);
});

test("pre-aborted requests report ABORTED before opening a connection", async () => {
  await assert.rejects(requestJson(nextIpcEndpoint("unused"), "/health", {
    signal: AbortSignal.abort(),
  }), { code: "ABORTED" });
});

test("IPv4 loopback guard revokes pending grants and resumes dispatch", async t => {
  const upstream = await fakeUpstream(t);
  const { server } = createGuardServer({ upstream, leaseMs: 10000 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const endpoint = { host: "127.0.0.1", port: server.address().port };
  const post = (path, body) => requestJson(endpoint, path, { method: "POST", body });
  const lease = await post("/lease/acquire", {});
  assert.equal(lease.status, 200);
  const revoked = await post("/foreground", { active: true });
  assert.equal(revoked.body.guard.counters.revokedByForeground, 1);
  assert.equal((await post("/lease/acquire", {})).body.error, "FOREGROUND");
  await post("/foreground", { active: false });
  const result = await runLanDispatch({ endpoints: [endpoint], probeRounds: 2 });
  assert.equal(result.completion.tokens_predicted, 24);
});

test("dispatch extrapolates from seven decoding intervals for eight generated tokens", async t => {
  const worker = await guardedWorker(t, { predictedMs: 70 });
  const result = await runLanDispatch({ endpoints: [worker], probeRounds: 2 });
  assert.equal(result.workers[0].calibration.perTokenMs, 10);
});

test("dispatch skips unreliable workers before sending the prompt", async t => {
  const bad = await guardedWorker(t, { fault: "bad-health" });
  const good = await guardedWorker(t);
  const result = await runLanDispatch({ endpoints: [bad, good], probeRounds: 2 });
  assert.equal(result.selected, "far");
  assert.deepEqual(result.workers[0].blockers, ["UNRELIABLE_PROBES"]);
  assert.deepEqual(bad.upstreamCalls.map(call => call.path), ["/health", "/health"]);
});

test("retarget a final lease revoked before start without duplicating work", async t => {
  const near = await guardedWorker(t, { predictedMs: 4 });
  const far = await guardedWorker(t, { predictedMs: 400 });
  const start = near.guard.start.bind(near.guard);
  near.guard.start = grant => {
    if (grant.token === 2) near.guard.setForeground(true);
    return start(grant);
  };
  const result = await runLanDispatch({ endpoints: [near, far], probeRounds: 2 });
  assert.equal(result.retargeted, true);
  assert.equal(result.attempts[0].reason, "LEASE_EXPIRED");
  assert.equal(result.selected, "far");
  const calls = worker => worker.upstreamCalls.filter(c => c.path === "/completion").map(c => c.body.n_predict);
  assert.deepEqual(calls(near), [8]);
  assert.deepEqual(calls(far), [8, 24]);
});

test("guarded LAN dispatch scrubs private paths, ranks workers, and retargets on contention race", async t => {
  const near = await guardedWorker(t, { predictedMs: 400 }, { capacityGiB: 24, slotGiB: 16, leaseMs: 10000 });
  const far = await guardedWorker(t, { predictedMs: 4 }, { capacityGiB: 24, slotGiB: 16, leaseMs: 10000 });

  const endpoints = [
    { id: "near", socketPath: near.socketPath },
    { id: "far", socketPath: far.socketPath },
  ];

  const normal = await runLanDispatch({ endpoints, probeRounds: 3 });
  assert.equal(normal.selected, "far");
  assert.equal(normal.retargeted, false);
  assert.equal(normal.model, "stories.gguf");
  assert.doesNotMatch(JSON.stringify(normal), /private/);

  const origAcquire = far.guard.acquire.bind(far.guard);
  let farAcquireCalls = 0;
  let heldCompetingGrant = null;
  far.guard.acquire = (opts, atMs) => {
    farAcquireCalls += 1;
    if (farAcquireCalls === 2) {
      heldCompetingGrant = origAcquire({ clientId: "competitor" }, atMs);
    }
    return origAcquire(opts, atMs);
  };

  const retargeted = await runLanDispatch({ endpoints, probeRounds: 3 });
  assert.equal(retargeted.recommended, "far");
  assert.equal(retargeted.selected, "near");
  assert.equal(retargeted.retargeted, true);
  assert.deepEqual(retargeted.attempts.map(a => [a.worker, a.admitted, a.reason ?? null]), [
    ["far", false, "NO_SLOT"],
    ["near", true, null],
  ]);

  await assert.rejects(
    runLanDispatch({ endpoints, probeRounds: 3, prefer: "far" }),
    err => err.code === "NO_SLOT" && err.worker === "far",
  );
  far.guard.release(heldCompetingGrant);
});

test("guard server rejects missing/empty lease headers, model mismatch, and never reroutes mid-flight 503", async t => {
  const a = await guardedWorker(t, { modelPath: "C:\\m\\alpha.gguf" });
  const b = await guardedWorker(t, { modelPath: "D:\\m\\beta.gguf" });

  const rawRes = await requestJson(
    { socketPath: a.socketPath },
    "/completion",
    {
      method: "POST",
      headers: {
        "x-lease-id": "",
        "x-slot-index": "",
        "x-fencing-token": "",
      },
      body: { prompt: "hi", n_predict: 4 },
    },
  );
  assert.equal(rawRes.status, 403);
  assert.equal(rawRes.body.error, "MISSING_LEASE");

  await assert.rejects(
    runLanDispatch({
      endpoints: [
        { id: "near", socketPath: a.socketPath },
        { id: "far", socketPath: b.socketPath },
      ],
      probeRounds: 2,
    }),
    err => err.code === "MODEL_MISMATCH" && err.worker === "far",
  );

  const okWorker = await guardedWorker(t, { predictedMs: 200 });
  const flakyWorker = await guardedWorker(t, { predictedMs: 4, fault: "fail-final" });
  await assert.rejects(
    runLanDispatch({
      endpoints: [
        { id: "near", socketPath: okWorker.socketPath },
        { id: "far", socketPath: flakyWorker.socketPath },
      ],
      probeRounds: 2,
    }),
    err => err.code === "HTTP_503" && err.worker === "far",
  );
  assert.equal(flakyWorker.guard.status().counters.completed, 1);
  assert.equal(flakyWorker.guard.status().freeSlots, 1);
  assert.deepEqual(
    okWorker.upstreamCalls.filter(c => c.path === "/completion").map(c => c.body.n_predict),
    [8],
  );
});

test("strict IPv4 validation rejects DNS names, leading zeros, and duplicate endpoints before I/O", () => {
  assert.equal(isExplicitIpv4("192.168.1.20"), true);
  assert.equal(isExplicitIpv4("127.0.0.1"), true);
  for (const bad of ["localhost", "worker.local", "192.168.01.1", "256.0.0.1", "::1", ""]) {
    assert.equal(isExplicitIpv4(bad), false);
  }
  assert.throws(() => normalizeEndpoints([{ id: "near", host: "localhost", port: 8080 }]), /INVALID_ENDPOINTS/);
  assert.deepEqual(parseEndpointList("127.0.0.1:8101,far=192.168.1.20:8102"), [
    { id: "near", host: "127.0.0.1", port: 8101 },
    { id: "far", host: "192.168.1.20", port: 8102 },
  ]);
  assert.throws(
    () => normalizeEndpoints(parseEndpointList("a=127.0.0.1:8101,b=127.0.0.1:8101")),
    /DUPLICATE_ENDPOINT/,
  );
});
