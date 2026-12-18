import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  POLICIES,
  evaluateGuardrails,
  formatCsv,
  generateRttTrace,
  nearestRankP95,
  runTriadExperiment,
  simulateRound,
} from "./contention-triad.mjs";

test("stable and spiky RTT traces share exact 20.0 ms mean while differing in P95 (20 vs 110 ms)", () => {
  for (const seed of [1, 7, 42]) {
    const stable = generateRttTrace("stable", 10, seed);
    const spiky = generateRttTrace("spiky", 10, seed);
    assert.equal(stable.length, 100);
    assert.equal(spiky.length, 100);
    const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
    assert.equal(mean(stable), 20);
    assert.equal(mean(spiky), 20);
    assert.equal(nearestRankP95(stable), 20);
    assert.equal(nearestRankP95(spiky), 110);
    assert.deepEqual(spiky, generateRttTrace("spiky", 10, seed));
  }
});

test("on an idle remote worker TTFT includes exactly one round trip", () => {
  for (const [policy, ttft] of [["remote_primary", 45], ["backup_direct", 59]]) {
    const { records } = simulateRound({
      mode: "all_adopt", policy, requestsPerStream: 1, rttProfile: "stable", foreground: false,
    });
    assert.equal(records[0].ttftMs, ttft);
  }
});

test("a later submission can reach F first and cannot see the earlier packet in flight", () => {
  const config = { seed: 1, requestsPerStream: 1, rttProfile: "spiky", foreground: false };
  const { records } = simulateRound({ ...config, policy: "remote_primary" });
  const arrivals = records.map(r => r.submitMs + r.primaryRttMs / 2);
  assert.deepEqual(arrivals, [57, 18, 32]);
  const starts = records.map(r => r.submitMs + r.latencyMs - r.primaryRttMs / 2 - 100);
  assert.deepEqual(starts, [218, 18, 118]);

  // At t=60 the first packet (t=12 + 55) has not reached F yet.
  const probe = simulateRound({
    ...config, streamOffsetsMs: [10, 80, 200], focalStream: 1, policy: "eta_aware",
  });
  assert.equal(probe.records[1].target, "F");
});

test("one old spike cannot restart cooldown indefinitely on an idle worker", () => {
  const { records } = simulateRound({
    seed: 1, focalStream: 0, policy: "retarget_1", intervalMs: 600,
    streamOffsetsMs: [0, 200, 400], foreground: false, cooldownRequests: 2,
  });
  const focal = records.filter(r => r.stream === 0);
  assert.equal(focal[0].primaryRttMs, 110);
  assert.deepEqual(focal.slice(0, 4).map(r => r.target), ["F", "B", "B", "F"]);
});

test("light contention + spiky RTT: retarget_2 filters isolated 110 ms spikes better than retarget_1", () => {
  // Staggered wide spacing (intervalMs = 600, offsets [0, 200, 400]) guarantees zero
  // queue overlap on F even after a 110 ms RTT spike (55 + 100 = 155 < 200);
  // only the 1-in-10 110 ms RTT spike exceeds spikeThresholdMs (95 ms).
  let retarget1Count = 0;
  let retarget2Count = 0;
  let misroute1 = 0;
  let misroute2 = 0;

  for (let seed = 1; seed <= 15; seed += 1) {
    const r1 = simulateRound({
      seed,
      focalStream: 2,
      policy: "retarget_1",
      mode: "focal_third",
      rttProfile: "spiky",
      intervalMs: 600,
      streamOffsetsMs: [0, 200, 400],
      foreground: false,
    });
    const r2 = simulateRound({
      seed,
      focalStream: 2,
      policy: "retarget_2",
      mode: "focal_third",
      rttProfile: "spiky",
      intervalMs: 600,
      streamOffsetsMs: [0, 200, 400],
      foreground: false,
    });
    for (const rec of r1.records.filter(x => x.stream === 2)) {
      if (rec.retargeted) retarget1Count += 1;
      if (rec.misrouted) misroute1 += 1;
    }
    for (const rec of r2.records.filter(x => x.stream === 2)) {
      if (rec.retargeted) retarget2Count += 1;
      if (rec.misrouted) misroute2 += 1;
    }
  }

  // Single-spike policy over-reacts to transient 110 ms network spikes; 2-window hysteresis dampens them.
  assert.ok(retarget1Count > retarget2Count);
  assert.ok(misroute1 > misroute2);
});

test("explicit foreground revocation diverts adaptive policies immediately without waiting 2 windows", () => {
  // Interval 75 ms < 90 ms foreground window guarantees focal arrivals inside foreground windows;
  // remote_primary hits foreground rejections on F, while retarget_2 diverts immediately (0 rejections).
  const fixed = simulateRound({
    seed: 3,
    focalStream: 2,
    policy: "remote_primary",
    mode: "focal_third",
    rttProfile: "stable",
    requestsPerStream: 28,
    intervalMs: 75,
    foreground: true,
  });
  const r2 = simulateRound({
    seed: 3,
    focalStream: 2,
    policy: "retarget_2",
    mode: "focal_third",
    rttProfile: "stable",
    requestsPerStream: 28,
    intervalMs: 75,
    foreground: true,
  });

  const fixedFocalRejects = fixed.records.filter(r => r.stream === 2 && r.rejected).length;
  const r2FocalRejects = r2.records.filter(r => r.stream === 2 && r.rejected).length;
  assert.ok(fixedFocalRejects > 0);
  assert.equal(r2FocalRejects, 0);
});

test("paired triad experiment compares focal_third vs all_adopt herd behavior with consistent denominators", () => {
  const summaries = runTriadExperiment({ seeds: 6, requestsPerStream: 16, intervalMs: 115 });
  assert.equal(summaries.length, 2 * 2 * POLICIES.length);

  for (const s of summaries) {
    assert.equal(s.rounds, 18);
    assert.equal(s.totalRequests, 18 * 16 * 3);
    assert.equal(s.succeeded + s.timedOut + s.rejected, s.totalRequests);
  }

  // Under heavy contention (intervalMs = 115, 3 streams × 100ms on F), focal retargeting
  // reduces both focal P95 and foreground handback wait compared to remote_primary!
  const find = (mode, rtt, pol) =>
    summaries.find(x => x.mode === mode && x.rttProfile === rtt && x.policy === pol);

  const primaryFocal = find("focal_third", "spiky", "remote_primary");
  const retarget2Focal = find("focal_third", "spiky", "retarget_2");
  assert.ok(retarget2Focal.focalCompletionP95Ms < primaryFocal.focalCompletionP95Ms);
  assert.ok(retarget2Focal.succeeded >= primaryFocal.succeeded);
  assert.ok(retarget2Focal.fgWaitMaxMs <= primaryFocal.fgWaitMaxMs);

  // Herd test: when ALL 3 streams switch to backup_direct simultaneously on B (145 ms compute),
  // B saturates much harder than when only the 3rd stream uses backup_direct!
  const soloBackup = find("focal_third", "spiky", "backup_direct");
  const herdBackup = find("all_adopt", "spiky", "backup_direct");
  assert.ok(herdBackup.focalCompletionP95Ms > soloBackup.focalCompletionP95Ms);

  const csv = formatCsv(summaries);
  assert.equal(csv.trim().split("\n").length, summaries.length + 1);
});

test("evaluateGuardrails rejects candidates that hurt success count, foreground handback, or worst stream", () => {
  const base = {
    totalRequests: 600,
    succeeded: 580,
    focalCompletionP95Ms: 420,
    allCompletionP95Ms: 430,
    worstStreamP95Ms: 450,
    fgWaitP95Ms: 60,
    fgWaitMaxMs: 75,
  };

  assert.deepEqual(
    evaluateGuardrails(base, {
      ...base,
      succeeded: 590,
      focalCompletionP95Ms: 260,
      allCompletionP95Ms: 360,
      worstStreamP95Ms: 410,
      fgWaitP95Ms: 50,
      fgWaitMaxMs: 70,
    }),
    { adopt: true, reasons: [] },
  );

  // Selfish optimization that improves focal stream but worsens foreground & worst stream is rejected!
  const selfish = evaluateGuardrails(base, {
    ...base,
    succeeded: 575,
    focalCompletionP95Ms: 210,
    worstStreamP95Ms: 510,
    fgWaitMaxMs: 95,
  });
  assert.equal(selfish.adopt, false);
  assert.deepEqual(selfish.reasons, [
    "OVERALL_SUCCESS_DROPPED",
    "FOREGROUND_HANDBACK_WORSENED",
    "WORST_STREAM_DEGRADED",
  ]);
});

test("triad.html and navigation links stay wired to browser-safe ES modules", async () => {
  const triadHtml = readFileSync(new URL("./triad.html", import.meta.url), "utf8");
  const triadJs = readFileSync(new URL("./triad-view.mjs", import.meta.url), "utf8");
  const leaseJs = readFileSync(new URL("./lease-guard.mjs", import.meta.url), "utf8");
  const indexHtml = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const netHtml = readFileSync(new URL("./network.html", import.meta.url), "utf8");

  assert.match(triadHtml, /src="\.\/triad-view\.mjs"/);
  assert.match(indexHtml, /href="\.\/triad\.html"/);
  assert.match(netHtml, /href="\.\/triad\.html"/);
  assert.doesNotMatch(triadJs, /node:/);
  assert.doesNotMatch(leaseJs, /node:/);
  const simulation = readFileSync(new URL("./contention-triad.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(simulation, /from\s*["']node:/);
  // Evaluate the browser path without Node's process global.
  const browserCode = "const process = undefined;\n" + simulation;
  const api = await import("data:text/javascript;base64," + Buffer.from(browserCode).toString("base64"));
  assert.equal(typeof api.simulateRound, "function");
});
