// End-to-end completion estimate for ONE whole request on ONE worker.
function quantity(value, field, positive = false) {
  if (!Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    throw new RangeError("Invalid " + field);
  }
}

export function estimate(job, worker) {
  quantity(job.requestMB, "requestMB");
  quantity(job.responseMB, "responseMB");
  quantity(job.requiredGiB, "requiredGiB", true);
  for (const key of ["capacityGiB", "rttMs", "queueMs", "coldMs", "computeMs"]) {
    quantity(worker[key], key);
  }
  for (const key of ["upMbps", "downMbps"]) quantity(worker[key], key, true);
  const blockers = [];
  if (worker.trusted !== true) blockers.push("untrusted");
  if (worker.capacityGiB < job.requiredGiB) blockers.push("vram");
  if (blockers.length) return { id: worker.id, blockers, parts: null, totalMs: null };
  const parts = {
    rtt: worker.rttMs,
    upload: job.requestMB * 8000 / worker.upMbps,
    queue: worker.queueMs,
    cold: worker.coldMs,
    compute: worker.computeMs,
    download: job.responseMB * 8000 / worker.downMbps,
  };
  const totalMs = Object.values(parts).reduce((a, b) => a + b, 0);
  quantity(totalMs, "totalMs");
  return { id: worker.id, blockers, parts, totalMs };
}

// Every policy sees exactly the same feasible candidates and breaks ties by input order.
export function plan(job, workers) {
  const ids = new Set();
  const routes = workers.map(worker => {
    if (typeof worker.id !== "string" || !worker.id.trim() || ids.has(worker.id)) {
      throw new TypeError("Worker IDs must be unique nonempty strings");
    }
    ids.add(worker.id);
    return estimate(job, worker);
  });
  const feasible = routes.filter(r => !r.blockers.length);
  const pick = score => feasible.reduce((best, r) =>
    best === null || score(r) < score(best) ? r : best, null)?.id ?? null;
  return {
    routes,
    choices: {
      nearest: pick(r => r.parts.rtt),
      fastest: pick(r => r.parts.compute),
      aware: pick(r => r.totalMs),
    },
  };
}

// Replay a synthetic counterfactual AFTER the routing decision is frozen.
export function evaluate({ routes, choices }, extraQueueMs = {}) {
  const results = new Map();
  for (const r of routes) {
    if (r.blockers.length) continue;
    const extra = Object.hasOwn(extraQueueMs, r.id) ? extraQueueMs[r.id] : 0;
    quantity(extra, "extraQueueMs");
    quantity(r.totalMs + extra, "completionMs");
    results.set(r.id, r.totalMs + extra);
  }
  const optimum = Math.min(...results.values());
  return Object.entries(choices).map(([policy, id]) => {
    const completionMs = results.get(id) ?? null;
    return { policy, id, completionMs, regretMs: completionMs === null ? null : completionMs - optimum };
  });
}
