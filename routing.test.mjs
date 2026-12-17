import test from "node:test";
import assert from "node:assert/strict";
import { route } from "./routing.mjs";

test("normal: the far worker wins despite the longer RTT", () => {
  const r = route();
  assert.equal(r.source, "synthetic");
  assert.equal(r.guard.action, "ALLOW");
  assert.equal(r.activePath, "ethernet");
  assert.equal(r.placement.choices.nearest, "near");
  assert.equal(r.chosen, "far");
  assert.deepEqual(r.placement.routes.map(row => row.totalMs), [262, 136]);
  assert.deepEqual(r.placement.routes[1].parts,
    { rtt: 12, upload: 80, queue: 0, cold: 0, compute: 24, download: 20 });
  assert.equal(route({ queueMs: 0 }).chosen, "near");
  assert.equal(route({ farMbps: 20 }).chosen, "near");
});

test("a recurring Ethernet spike forces Wi-Fi, then flips whole-request placement", () => {
  const r = route({ net: "jitter" });
  const { trace, replay } = r;
  assert.equal(trace[4].active, "ethernet");
  assert.equal(trace[5].probes.ethernet, 92);
  assert.equal(trace[5].reason, "pending");
  assert.equal(trace[6].reason, "switch");
  assert.equal(trace[6].active, "wifi");
  assert.equal(r.activePath, "wifi");
  assert.deepEqual([r.rttMs, r.farMbps, r.chosen], [27, 80, "near"]);
  assert.equal(r.placement.routes[1].totalMs, 301);
  assert.equal(replay.rows.find(x => x.policy === "bestEver").missPct, 16.667);
  assert.equal(replay.rows.find(x => x.policy === "recentP95").missPct, 0);
  assert.equal(replay.windows * replay.windowSize, trace.length);
  assert.equal(route({ net: "jitter", farMbps: 11 }).farMbps, 11);
});

test("both direct links fail over to relay, no missing packet enters the history", () => {
  const r = route({ net: "relay", foreground: true });
  assert.deepEqual(r.eligible, {near: false, far: true});
  assert.equal(r.activePath, "relay");
  assert.equal(r.chosen, "far");
  assert.deepEqual([r.rttMs, r.farMbps], [48, 40]);
  assert.equal(r.placement.routes[1].totalMs, 572);
  assert.equal(r.replay.excludedRounds, 6);
  assert.deepEqual(r.replay.rows, route().replay.rows);
  assert.ok(r.trace.some(t => t.active === "relay" && t.reason === "failover"));
  assert.equal(r.paths.ethernet.loss, 1);
  assert.equal(r.paths.wifi.p95, null);
});

test("all paths down prevents any remote placement even after a healthy history", () => {
  const r = route({ net: "outage" });
  assert.deepEqual(r.eligible, {near: true, far: false});
  assert.equal(r.trace[17].active, "ethernet");
  assert.equal(r.trace[19].reason, "unavailable");
  assert.deepEqual([r.activePath, r.rttMs, r.farMbps], [null, null, null]);
  assert.ok(Object.values(r.paths).every(p => p.loss === 1 && p.score === null));
  assert.equal(r.chosen, "near");
  assert.deepEqual(r.placement.routes[1].blockers, ["UNREACHABLE"]);
  const denied = route({ net: "outage", plugged: false });
  assert.equal(denied.guard.reason, "POWER");
  assert.equal(denied.chosen, null);
  assert.ok(Object.values(denied.placement.choices).every(v => v === null));
});

test("foreground veto removes even the fastest host, and single-host fit is a separate gate", () => {
  const busy = route({ foreground: true, queueMs: 0 });
  assert.equal(busy.guard.action, "DRAIN");
  assert.equal(busy.guard.reason, "FOREGROUND");
  assert.equal(busy.workers[0].trusted, false);
  assert.equal(busy.chosen, "far");
  const large = route({ requiredGiB: 24 });
  assert.deepEqual(large.eligible, {near: true, far: true});
  assert.equal(large.chosen, null);
  assert.ok(large.workers.every(w => w.trusted));
  assert.ok(large.placement.routes.every(r => r.blockers.includes("vram")));
  assert.equal(route({requiredGiB:16}).chosen, "far");
  assert.equal(route({requiredGiB:16,net:"outage"}).chosen, null);
});

test("invalid inputs cannot silently re-enable lending or unreachable paths", () => {
  for (const input of [{net:"unknown"}, {plugged:0}, {foreground:null}, {requestMB:-1},
    {queueMs:Infinity}, {requiredGiB:0}, {farMbps:NaN}, {farMbps:0}]) {
    assert.throws(() => route(input));
  }
});

const samples = (n = 18) => Array.from({ length: n }, () =>
  ({ ethernet: 15, wifi: 25, relay: null }));

test("supplied direct-pair probes drive replay, path changes and uncapped throughput", () => {
  const probes = samples(20);
  probes[2].ethernet = probes[8].ethernet = probes[14].ethernet = 100;
  const result = route({ probes, farMbps: 400 });
  assert.equal(result.source, "supplied-probes");
  assert.equal(result.activePath, "wifi");
  assert.equal(result.farMbps, 400);
  assert.equal(result.rttMs, 25);
  assert.equal(result.placement.routes[1].parts.upload, 40);
  assert.deepEqual(result.trace.map(t => t.probes), probes);
  assert.equal(result.replay.windows, 3);
  assert.equal(result.replay.excludedRounds, 2);
  assert.equal(result.replay.rows.find(x => x.policy === "bestEver").missPct, 16.667);
  assert.equal(result.replay.rows.find(x => x.policy === "recentP95").missPct, 0);
});

test("keep only complete contiguous windows after a missing direct observation", () => {
  const probes = samples(36);
  probes[23].wifi = null;
  const r = route({ probes });
  assert.equal(r.replay.windows, 2);
  assert.equal(r.replay.excludedRounds, 24);
  assert.equal(r.trace[23].probes.wifi, null);
  probes[24].ethernet = 0;
  const gap = route({ probes });
  assert.deepEqual(gap.replay.rows, []);
  assert.equal(gap.replay.windows, 0);
  assert.equal(gap.replay.excludedRounds, 36);
  assert.equal(gap.trace[24].probes.ethernet, 0);
});

test("supplied outages do not reuse old history or invent a synthetic route", () => {
  const probes = samples(24);
  for (const row of probes.slice(-6)) row.ethernet = row.wifi = null;
  const offline = route({ probes });
  assert.equal(offline.activePath, null);
  assert.equal(offline.rttMs, null);
  assert.equal(offline.paths.ethernet.loss, 1);
  assert.equal(offline.replay.excludedRounds, 24);
  assert.deepEqual(offline.replay.rows, []);
  for (const row of probes) row.relay = 61;
  const relay = route({ probes, farMbps: 300 });
  assert.equal(relay.activePath, "relay");
  assert.equal(relay.farMbps, 300);
  assert.equal(relay.trace.at(-1).probes.wifi, null);
  assert.deepEqual(relay.replay.rows, []);
});

test("never silently fill malformed probe rounds", () => {
  for (const probes of [null, [], samples(17), samples(201), new Array(18)])
    assert.throws(() => route({ probes }));
  for (const v of [undefined, "10", -1, Infinity, NaN]) {
    const probes = samples();
    probes[4].wifi = v;
    assert.throws(() => route({ probes }));
  }
  assert.equal(route({ probes: samples(200) }).trace.length, 200);
});

test("two 6 GiB budgets require splitting a 10 GiB model without deducting headroom twice", () => {
  const budgets = { nearGiB: 6, farGiB: 6, queueMs: 0 };
  const r = route(budgets);
  assert.deepEqual(r.workers.map(w => w.capacityGiB), [6, 6]);
  assert.equal(r.guard.action, "ALLOW");
  assert.deepEqual(r.eligible, { near: true, far: true });
  assert.equal(r.chosen, null);
  assert.equal(route({ ...budgets, requiredGiB: 6 }).chosen, "near");
  assert.equal(route({ ...budgets, nearGiB: 1, requiredGiB: 6 }).chosen, "far");
  assert.equal(route({ ...budgets, nearGiB: 32, requiredGiB: 32 }).chosen, "near");
  for (const v of [null, 0, 33, 2.5, "6", -1]) {
    assert.throws(() => route({ nearGiB: v }));
    assert.throws(() => route({ farGiB: v }));
  }
});
