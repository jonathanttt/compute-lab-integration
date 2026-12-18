// AC Experiment #1: Three-stream shared-GPU contention, tail-spike retargeting,
// herd stampede check, and foreground handback guardrails.
// Pure Node.js 22 ESM with zero external dependencies.
import { pathToFileURL } from "node:url";

export const POLICIES = Object.freeze([
  "local",
  "remote_primary",
  "backup_direct",
  "eta_aware",
  "retarget_1",
  "retarget_2",
]);

export const RTT_PROFILES = Object.freeze(["stable", "spiky"]);
export const MODES = Object.freeze(["focal_third", "all_adopt"]);

const DEFAULT_WORKERS = Object.freeze({
  L: { id: "L", prefillMs: 70, decodeMs: 210, computeMs: 280, baseRttMs: 0 },
  F: { id: "F", prefillMs: 25, decodeMs: 75, computeMs: 100, baseRttMs: 20 },
  B: { id: "B", prefillMs: 35, decodeMs: 110, computeMs: 145, baseRttMs: 24 },
});

// Deterministic 32-bit PRNG so paired rounds share identical arrivals and RTTs.
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function nearestRankP95(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length - Math.floor(sorted.length / 20) - 1];
}

// Lab 01 paired RTT generator: both "stable" (all 20 ms) and "spiky"
// (nine 10 ms + one 110 ms per block of 10) have exact mean 20.0 ms.
export function generateRttTrace(profile, blocks = 12, seed = 1) {
  if (!RTT_PROFILES.includes(profile)) {
    throw new RangeError(`Unknown RTT profile: ${profile}`);
  }
  if (!Number.isInteger(blocks) || blocks < 1) {
    throw new RangeError("blocks must be a positive integer");
  }
  const rng = mulberry32(seed ^ 0x9e3779b9);
  const out = [];
  for (let b = 0; b < blocks; b += 1) {
    if (profile === "stable") {
      for (let i = 0; i < 10; i += 1) out.push(20);
    } else {
      const chunk = [10, 10, 10, 10, 10, 10, 10, 10, 10, 110];
      for (let i = chunk.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [chunk[i], chunk[j]] = [chunk[j], chunk[i]];
      }
      out.push(...chunk);
    }
  }
  return out;
}

function defaultForegroundWindows(requestsPerStream, intervalMs) {
  const horizon = requestsPerStream * intervalMs;
  const windows = [];
  for (let t = 420; t + 90 < horizon; t += 760) {
    windows.push({ startMs: t, endMs: t + 90, noticeLeadMs: 30 });
  }
  return windows;
}

// Check if worker F is inside or entering an announced foreground window whose
// revocation notice has already reached the client at decision time `nowMs`.
function visibleRevocationOnPrimary(fgWindows, nowMs, oneWayNoticeMs) {
  for (const w of fgWindows) {
    const noticeVisibleAt = w.startMs - w.noticeLeadMs + oneWayNoticeMs;
    if (nowMs >= noticeVisibleAt && nowMs < w.endMs) {
      return true;
    }
  }
  return false;
}

function workerBlockedByForegroundAtArrival(fgWindows, arrivalAtWorkerMs) {
  for (const w of fgWindows) {
    if (arrivalAtWorkerMs >= w.startMs && arrivalAtWorkerMs < w.endMs) {
      return w;
    }
  }
  return null;
}

// Simulate one complete paired round with 3 streams (0, 1, 2) rebuilt from clean
// empty queues. Causal rule: at `submitMs`, a stream only sees observations whose
// `visibleAtMs <= submitMs`, never future or in-flight state from peers.
export function simulateRound({
  seed = 1,
  focalStream = 2,
  policy = "eta_aware",
  backgroundPolicy = "remote_primary",
  mode = "focal_third",
  rttProfile = "spiky",
  requestsPerStream = 20,
  intervalMs = 220,
  streamOffsetsMs = [0, 12, 24],
  spikeThresholdMs = 95,
  cooldownRequests = 2,
  deadlineMs = 650,
  foreground = true,
} = {}) {
  if (!POLICIES.includes(policy) || !POLICIES.includes(backgroundPolicy)) {
    throw new RangeError("Unknown scheduling policy");
  }
  if (!MODES.includes(mode)) throw new RangeError(`Unknown mode: ${mode}`);
  if (![0, 1, 2].includes(focalStream)) throw new RangeError("focalStream must be 0, 1, or 2");
  if (!Number.isInteger(requestsPerStream) || requestsPerStream < 1) {
    throw new RangeError("requestsPerStream must be >= 1");
  }

  const workers = {
    L: [{ ...DEFAULT_WORKERS.L, freeAtMs: 0 }, { ...DEFAULT_WORKERS.L, freeAtMs: 0 }, { ...DEFAULT_WORKERS.L, freeAtMs: 0 }],
    F: { ...DEFAULT_WORKERS.F, freeAtMs: 0 },
    B: { ...DEFAULT_WORKERS.B, freeAtMs: 0 },
  };

  const blocks = Math.ceil((requestsPerStream * 3 + 10) / 10);
  const fRtts = generateRttTrace(rttProfile, blocks, seed);
  const fgWindows = foreground ? defaultForegroundWindows(requestsPerStream, intervalMs) : [];

  // Periodic background telemetry beacons emitted by F & B every 60 ms; each
  // stream sees a beacon only after half-RTT propagation (`visibleAtMs`).
  const beacons = [];
  // Track completed observations per stream (from its own replies + public beacons).
  const streamState = [0, 1, 2].map(s => ({
    id: s,
    policy: mode === "all_adopt" ? policy : (s === focalStream ? policy : backgroundPolicy),
    consecutiveSpikesOnF: 0,
    cooldownLeft: 0,
    observations: [],
  }));

  // Build chronologically ordered request arrivals across all 3 streams.
  const arrivals = [];
  const jitterRng = mulberry32(seed ^ 0x51ed270b);
  for (let step = 0; step < requestsPerStream; step += 1) {
    for (let s = 0; s < 3; s += 1) {
      const base = step * intervalMs + streamOffsetsMs[s];
      const microOffset = Math.floor(jitterRng() * 5);
      arrivals.push({
        reqId: arrivals.length,
        stream: s,
        step,
        submitMs: base + microOffset,
        primaryRttMs: fRtts[step * 3 + s],
      });
    }
  }
  arrivals.sort((a, b) => a.submitMs - b.submitMs || a.stream - b.stream);

  // Track foreground user wait times when F is still busy at `w.startMs`.
  // Pre-seed scheduled foreground occupancy on F: when `F` reaches `w.startMs`,
  // foreground owns `F` through `w.endMs`, after any already-running job drains!
  const fgWaits = [];
  let fgCursor = 0;

  function advanceForegroundUpTo(timeMs) {
    while (fgCursor < fgWindows.length && fgWindows[fgCursor].startMs <= timeMs) {
      const w = fgWindows[fgCursor];
      const drainDelay = Math.max(0, workers.F.freeAtMs - w.startMs);
      fgWaits.push({
        windowStartMs: w.startMs,
        handbackDelayMs: drainDelay,
        fgFinishMs: Math.max(w.endMs, workers.F.freeAtMs + (w.endMs - w.startMs)),
      });
      // Foreground occupies F until it finishes its interactive burst.
      workers.F.freeAtMs = Math.max(workers.F.freeAtMs, w.startMs) + (w.endMs - w.startMs);
      fgCursor += 1;
    }
  }

  let nextBeaconMs = 0;
  function emitBeaconsUpTo(timeMs, sampleRttF) {
    while (nextBeaconMs <= timeMs) {
      advanceForegroundUpTo(nextBeaconMs);
      const qF = Math.max(0, workers.F.freeAtMs - nextBeaconMs);
      const qB = Math.max(0, workers.B.freeAtMs - nextBeaconMs);
      beacons.push({
        emittedAtMs: nextBeaconMs,
        visibleAtFMs: nextBeaconMs + sampleRttF / 2,
        visibleAtBMs: nextBeaconMs + workers.B.baseRttMs / 2,
        queueFMs: qF,
        queueBMs: qB,
      });
      nextBeaconMs += 60;
    }
  }

  // Exact counterfactual finish if `target` were chosen at `req.submitMs`
  // without altering committed state (used ONLY post-hoc to score misroutes,
  // NEVER fed into any policy decision!).
  function counterfactualFinish(req, target) {
    if (target === "L") {
      const lane = workers.L[req.stream];
      const start = Math.max(req.submitMs, lane.freeAtMs);
      return { rejected: false, finishMs: start + lane.computeMs, ttftMs: (start - req.submitMs) + lane.prefillMs };
    }
    const rtt = target === "F" ? req.primaryRttMs : workers.B.baseRttMs;
    const arriveWorker = req.submitMs + rtt / 2;
    if (target === "F" && workerBlockedByForegroundAtArrival(fgWindows, arriveWorker)) {
      return { rejected: true, finishMs: Infinity, ttftMs: Infinity };
    }
    const host = target === "F" ? workers.F : workers.B;
    const start = Math.max(arriveWorker, host.freeAtMs);
    const finishWorker = start + host.computeMs;
    return {
      rejected: false,
      startMs: start,
      finishWorkerMs: finishWorker,
      finishMs: finishWorker + rtt / 2,
      ttftMs: (start - req.submitMs) + host.prefillMs + rtt,
    };
  }

  function latestCausalView(st, submitMs, currentPrimaryRtt) {
    // Only observations whose reply/beacon has ALREADY arrived by `submitMs`.
    let queueF = 0;
    let rttF = 20;
    let queueB = 0;
    for (const b of beacons) {
      if (b.visibleAtFMs <= submitMs) queueF = b.queueFMs;
      if (b.visibleAtBMs <= submitMs) queueB = b.queueBMs;
    }
    const visibleRepliesF = st.observations
      .filter(o => o.target === "F" && o.visibleAtMs <= submitMs);
    if (visibleRepliesF.length > 0) {
      const last = visibleRepliesF.at(-1);
      rttF = last.rttMs;
      // Blend fresh reply queue with newer beacon if beacon was emitted later.
      if (last.emittedAtMs >= (beacons.filter(b => b.visibleAtFMs <= submitMs).at(-1)?.emittedAtMs ?? -1)) {
        queueF = last.queueMs;
      }
    }
    // Count consecutive recent spike observations visible up to `submitMs`.
    let streak = 0;
    for (let i = visibleRepliesF.length - 1; i >= 0; i -= 1) {
      const obs = visibleRepliesF[i];
      if (obs.queueMs + obs.rttMs > spikeThresholdMs) streak += 1;
      else break;
    }
    // Also check if the latest visible beacon alone already proves heavy queue on F.
    if (streak === 0 && queueF + rttF > spikeThresholdMs) {
      streak = 1;
    }
    const revoked = visibleRevocationOnPrimary(fgWindows, submitMs, currentPrimaryRtt / 2);
    return { queueF, rttF, queueB, streak, revoked };
  }

  function chooseTarget(st, req) {
    const p = st.policy;
    if (p === "local") return { target: "L", retargeted: false };
    if (p === "backup_direct") return { target: "B", retargeted: false };
    if (p === "remote_primary") return { target: "F", retargeted: false };

    const view = latestCausalView(st, req.submitMs, req.primaryRttMs);
    const localQueue = Math.max(0, workers.L[req.stream].freeAtMs - req.submitMs);
    const estL = localQueue + DEFAULT_WORKERS.L.computeMs;
    const estB = view.queueB + DEFAULT_WORKERS.B.baseRttMs + DEFAULT_WORKERS.B.computeMs;
    const estF = view.queueF + view.rttF + DEFAULT_WORKERS.F.computeMs;

    // Rule from AC-research-review.md: explicit revocation / lease expiry
    // ALWAYS stops dispatch to F immediately, without waiting another window.
    if (view.revoked) {
      return { target: estB <= estL ? "B" : "L", retargeted: true, reason: "revoked" };
    }

    if (p === "eta_aware") {
      const candidates = [
        ["F", estF],
        ["B", estB],
        ["L", estL],
      ].sort((a, b) => a[1] - b[1]);
      return { target: candidates[0][0], retargeted: candidates[0][0] !== "F" };
    }

    const neededStreak = p === "retarget_1" ? 1 : 2;
    if (st.cooldownLeft > 0) {
      st.cooldownLeft -= 1;
      return { target: estB <= estL ? "B" : "L", retargeted: true, reason: "cooldown" };
    }
    if (view.streak >= neededStreak) {
      st.cooldownLeft = Math.max(0, cooldownRequests - 1);
      return { target: estB <= estL ? "B" : "L", retargeted: true, reason: "spike" };
    }
    return { target: "F", retargeted: false };
  }

  const records = [];
  for (const req of arrivals) {
    emitBeaconsUpTo(req.submitMs, req.primaryRttMs);
    advanceForegroundUpTo(req.submitMs);

    const st = streamState[req.stream];
    const cf = {
      L: counterfactualFinish(req, "L"),
      F: counterfactualFinish(req, "F"),
      B: counterfactualFinish(req, "B"),
    };
    const bestExPostMs = Math.min(cf.L.finishMs, cf.F.finishMs, cf.B.finishMs) - req.submitMs;

    const decision = chooseTarget(st, req);
    const chosen = decision.target;
    const outcome = cf[chosen];

    if (outcome.rejected) {
      records.push({
        ...req,
        target: chosen,
        retargeted: decision.retargeted,
        rejected: true,
        timedOut: false,
        succeeded: false,
        latencyMs: null,
        ttftMs: null,
        misrouted: true,
      });
      continue;
    }

    // Commit occupancy on the chosen worker.
    if (chosen === "L") {
      workers.L[req.stream].freeAtMs = outcome.finishMs;
    } else if (chosen === "F") {
      const arriveAtF = req.submitMs + req.primaryRttMs / 2;
      const queueExperienced = Math.max(0, workers.F.freeAtMs - arriveAtF);
      workers.F.freeAtMs = outcome.finishWorkerMs;
      st.observations.push({
        target: "F",
        emittedAtMs: outcome.finishWorkerMs,
        visibleAtMs: outcome.finishMs,
        queueMs: queueExperienced,
        rttMs: req.primaryRttMs,
      });
    } else {
      workers.B.freeAtMs = outcome.finishWorkerMs;
    }

    const latencyMs = outcome.finishMs - req.submitMs;
    const timedOut = latencyMs > deadlineMs;
    const misrouted = latencyMs - bestExPostMs > 5;
    records.push({
      ...req,
      target: chosen,
      retargeted: decision.retargeted,
      rejected: false,
      timedOut,
      succeeded: !timedOut,
      latencyMs,
      ttftMs: outcome.ttftMs,
      misrouted,
    });
  }

  // Flush any remaining foreground windows to capture all handback measurements.
  advanceForegroundUpTo(Infinity);

  return { seed, focalStream, mode, rttProfile, policy, records, fgWaits };
}

// Run paired rounds across `seeds` and all 3 focal stream positions (3 × seeds rounds),
// rebuilding queues from scratch every round.
export function runTriadExperiment({
  seeds = 12,
  requestsPerStream = 20,
  intervalMs = 220,
  backgroundPolicy = "remote_primary",
  modes = MODES,
  rttProfiles = RTT_PROFILES,
  policies = POLICIES,
  deadlineMs = 650,
  foreground = true,
} = {}) {
  if (!Number.isInteger(seeds) || seeds < 1) throw new RangeError("seeds must be >= 1");
  const summaries = [];

  for (const mode of modes) {
    for (const rttProfile of rttProfiles) {
      for (const policy of policies) {
        const allLat = [];
        const allTtft = [];
        const focalLat = [];
        const focalTtft = [];
        const byStreamLat = [[], [], []];
        const fgDelays = [];
        let totalRequests = 0;
        let succeeded = 0;
        let timedOut = 0;
        let rejected = 0;
        let retargetCount = 0;
        let misroutes = 0;
        let rounds = 0;

        // In all_adopt, rotating focalStream is symmetric; keep the exact same
        // (seed, slot) pairing so denominators match focal_third 1-for-1.
        for (let seed = 1; seed <= seeds; seed += 1) {
          for (const focalStream of [0, 1, 2]) {
            rounds += 1;
            const round = simulateRound({
              seed,
              focalStream,
              policy,
              backgroundPolicy,
              mode,
              rttProfile,
              requestsPerStream,
              intervalMs,
              deadlineMs,
              foreground,
            });
            for (const rec of round.records) {
              totalRequests += 1;
              if (rec.retargeted) retargetCount += 1;
              if (rec.misrouted) misroutes += 1;
              if (rec.rejected) {
                rejected += 1;
                continue;
              }
              if (rec.timedOut) timedOut += 1;
              else succeeded += 1;
              allLat.push(rec.latencyMs);
              allTtft.push(rec.ttftMs);
              byStreamLat[rec.stream].push(rec.latencyMs);
              if (rec.stream === focalStream) {
                focalLat.push(rec.latencyMs);
                focalTtft.push(rec.ttftMs);
              }
            }
            for (const fw of round.fgWaits) {
              fgDelays.push(fw.handbackDelayMs);
            }
          }
        }

        const streamP95s = byStreamLat.map(xs => nearestRankP95(xs) ?? Infinity);
        summaries.push({
          mode,
          rttProfile,
          policy,
          rounds,
          totalRequests,
          succeeded,
          timedOut,
          rejected,
          rejectRate: Number((rejected / totalRequests).toFixed(4)),
          allCompletionP95Ms: nearestRankP95(allLat),
          allTtftP95Ms: nearestRankP95(allTtft),
          focalCompletionP95Ms: nearestRankP95(focalLat),
          focalTtftP95Ms: nearestRankP95(focalTtft),
          worstStreamP95Ms: Math.max(...streamP95s),
          retargetCount,
          misrouteRate: Number((misroutes / totalRequests).toFixed(4)),
          fgWaitP95Ms: nearestRankP95(fgDelays) ?? 0,
          fgWaitMaxMs: fgDelays.length ? Math.max(...fgDelays) : 0,
        });
      }
    }
  }
  return summaries;
}

// Decision guardrail from AC-research-review.md §5:
// Retain baseline if overall successes drop, foreground handback worsens,
// worst-off stream P95 worsens, or neither focal nor overall P95 improves.
export function evaluateGuardrails(baseline, candidate) {
  if (!baseline || !candidate) throw new TypeError("Both baseline and candidate summaries are required");
  const reasons = [];
  if (candidate.totalRequests !== baseline.totalRequests) {
    reasons.push("DENOMINATOR_MISMATCH");
  }
  if (candidate.succeeded < baseline.succeeded) {
    reasons.push("OVERALL_SUCCESS_DROPPED");
  }
  if (candidate.fgWaitP95Ms > baseline.fgWaitP95Ms || candidate.fgWaitMaxMs > baseline.fgWaitMaxMs) {
    reasons.push("FOREGROUND_HANDBACK_WORSENED");
  }
  if (candidate.worstStreamP95Ms > baseline.worstStreamP95Ms) {
    reasons.push("WORST_STREAM_DEGRADED");
  }
  const improved = candidate.focalCompletionP95Ms < baseline.focalCompletionP95Ms ||
    candidate.allCompletionP95Ms < baseline.allCompletionP95Ms;
  if (!improved) {
    reasons.push("NO_P95_IMPROVEMENT");
  }
  return { adopt: reasons.length === 0, reasons };
}

export function formatCsv(summaries) {
  const columns = [
    "mode", "rttProfile", "policy", "rounds", "totalRequests",
    "succeeded", "timedOut", "rejected", "rejectRate",
    "allCompletionP95Ms", "allTtftP95Ms", "focalCompletionP95Ms", "focalTtftP95Ms",
    "worstStreamP95Ms", "retargetCount", "misrouteRate", "fgWaitP95Ms", "fgWaitMaxMs",
  ];
  const lines = [columns.join(",")];
  for (const row of summaries) {
    lines.push(columns.map(col => row[col] ?? "").join(","));
  }
  return lines.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const format = process.argv.includes("--csv") ? "csv" : "json";
  const summaries = runTriadExperiment();
  if (format === "csv") {
    process.stdout.write(formatCsv(summaries));
  } else {
    const byKey = (mode, rtt, pol) =>
      summaries.find(s => s.mode === mode && s.rttProfile === rtt && s.policy === pol);
    const evaluations = [];
    for (const rtt of RTT_PROFILES) {
      const base = byKey("focal_third", rtt, "remote_primary");
      for (const pol of ["eta_aware", "retarget_1", "retarget_2", "backup_direct"]) {
        const cand = byKey("focal_third", rtt, pol);
        evaluations.push({
          rttProfile: rtt,
          candidate: pol,
          ...evaluateGuardrails(base, cand),
        });
      }
    }
    console.log(JSON.stringify({ summaries, evaluations }, null, 2));
  }
}
