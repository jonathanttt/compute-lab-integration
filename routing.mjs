import { compare } from "./vendor/rtt-replay-lab/replay.mjs";
import { evaluate } from "./vendor/desktop-lending-guard/guard.mjs";
import { Selector } from "./vendor/multi-nic-path-selector/selector.mjs";
import { plan } from "./vendor/network-aware-placement/placement.mjs";

const pathNames = ["ethernet", "wifi", "relay"];
const windowSize = 6;

function synthetic(net) {
  const ethernet = [8, 10, 9, 11, 10, net === "jitter" ? 92 : 12];
  const wifi = [23, 24, 22, 27, 23, 25];
  const rounds = Array.from({ length: 18 }, (_, i) => ({
    ethernet: ethernet[i % windowSize], wifi: wifi[i % windowSize], relay: 48,
  }));
  if (net === "outage" || net === "relay") {
    for (let i = 0; i < windowSize; i++)
      rounds.push({ ethernet: null, wifi: null, relay: net === "relay" ? 48 : null });
  }
  return rounds;
}

function supplied(probes) {
  if (!Array.isArray(probes) || probes.length < 18 || probes.length > 200)
    throw RangeError("Expected 18 to 200 probe rounds");
  return Array.from(probes, (row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        !pathNames.every(k => Object.hasOwn(row, k) &&
          (row[k] === null || (Number.isFinite(row[k]) && row[k] >= 0))))
      throw TypeError("Expected ethernet, wifi and relay RTTs or null at round " + (index + 1));
    return { ethernet: row.ethernet, wifi: row.wifi, relay: row.relay };
  });
}

function historical(rounds, simulated) {
  // The original two-path replay requires paired positive observations.
  // Simulations have a known pre-fault baseline. For imported data only
  // the newest contiguous suffix can qualify; never bridge or impute a gap.
  const end = simulated ? 18 : rounds.length;
  let start = end;
  while (start > 0 && rounds[start - 1].ethernet > 0 && rounds[start - 1].wifi > 0) start--;
  const count = Math.floor((end - start) / windowSize);
  const history = [];
  if (count >= 2) {
    for (let i = end - count * windowSize; i < end; i += windowSize) {
      const rows = rounds.slice(i, i + windowSize);
      history.push([rows.map(p => p.ethernet), rows.map(p => p.wifi)]);
    }
  }
  const limitMs = 30;
  return {
    paths: pathNames.slice(0, 2), limitMs, windowSize, windows: history.length,
    excludedRounds: rounds.length - windowSize * history.length,
    rows: history.length ? compare(history, { limit: limitMs }) : [],
  };
}

function network(net, ceilingMbps, probes) {
  const simulated = probes === undefined;
  const rounds = simulated ? synthetic(net) : supplied(probes);
  const selector = new Selector(pathNames, { windowSize });
  let decision;
  // Round order only. No wall-clock freshness can be inferred from RTT values.
  const trace = rounds.map((probes, i) => {
    const round = i + 1;
    decision = selector.step(round * 250, probes);
    return { round, probes, active: decision.active, reason: decision.reason };
  });
  const { active, paths } = decision;
  const cap = { ethernet: ceilingMbps, wifi: 80, relay: 40 };
  return {
    source: simulated ? "synthetic" : "supplied-probes",
    activePath: active, paths, trace,
    rttMs: active === null ? null : paths[active].p95,
    farMbps: active === null ? null : simulated ? Math.min(cap[active], ceilingMbps) : ceilingMbps,
    replay: historical(rounds, simulated),
  };
}

function desktop(foreground, plugged, requiredGiB, nearGiB) {
  // nearGiB is already net of desktop headroom. Whole-model fit is checked separately
  // so this host can still run a stage of a larger model.
  const loan = { mib: Math.min(requiredGiB, nearGiB) * 1024, writeMiB: 0, watts: 60, seconds: 300 };
  let state;
  for (let tick = 0; tick < 4; tick++) {
    const at = Date.UTC(2026, 0, 1, 12, 0, tick * 5);
    const sample = {
      at, zone: "Asia/Taipei", consent: true, idleSec: 600, gpuPct: 8,
      interactive: tick === 3 && foreground, ac: tick < 3 || plugged,
      diskHealthy: true, availableMiB: (nearGiB + 2) * 1024,
      writeBudgetMiB: 100, energyBudgetWh: 10,
    };
    state = evaluate(sample, loan, at, state);
  }
  return state;
}

export function route({
  queueMs = 180, farMbps = 200, foreground = false, plugged = true,
  net = "normal", requestMB = 2, requiredGiB = 10, nearGiB = 12, farGiB = 16, probes,
} = {}) {
  if (probes === undefined && !["normal", "jitter", "relay", "outage"].includes(net))
    throw Error("Invalid net");
  if (typeof foreground !== "boolean" || typeof plugged !== "boolean")
    throw TypeError("Expected boolean foreground and plugged flags");
  if (![nearGiB, farGiB].every(v => Number.isInteger(v) && v >= 1 && v <= 32))
    throw RangeError("Expected 1 to 32 lendable GiB per GPU");
  if (![queueMs, farMbps, requestMB, requiredGiB].every(Number.isFinite) ||
      queueMs < 0 || farMbps <= 0 || requestMB < 0 || requiredGiB <= 0)
    throw RangeError("Invalid timing, bandwidth, payload or memory requirement");

  const links = network(net, farMbps, probes);
  const guard = desktop(foreground, plugged, requiredGiB, nearGiB);
  const eligible = { near: guard.action === "ALLOW", far: links.activePath !== null };
  const workers = [
    { id: "near", trusted: eligible.near, capacityGiB: nearGiB, rttMs: 2,
      upMbps: 1000, downMbps: 1000, queueMs, coldMs: 0, computeMs: 60 },
    { id: "far", trusted: eligible.far, capacityGiB: farGiB, rttMs: links.rttMs,
      upMbps: links.farMbps, downMbps: links.farMbps, queueMs: 0, coldMs: 0, computeMs: 24 },
  ];
  const job = { requiredGiB, requestMB, responseMB: 0.5 };
  const placement = plan(job, workers.filter(w => eligible[w.id]));
  // Preserve both rows for inspection, including explicit no-route outcomes.
  placement.routes = workers.map(w => placement.routes.find(r => r.id === w.id) ?? {
    id: w.id, blockers: [w.id === "near" ? guard.reason : "UNREACHABLE"],
    parts: null, totalMs: null,
  });
  return {
    eligible, ...links, guard, workers, job, placement,
    chosen: placement.choices.aware,
  };
}
