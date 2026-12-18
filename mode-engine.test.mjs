import test from "node:test";
import assert from "node:assert/strict";
import { campus } from "./campus.mjs";
import { newEdge } from "./topology.mjs";
import { modePresets, planModes, scanModes } from "./mode-engine.mjs";

const node = (s, id) => s.nodes.find(n => n.id === id);
const edge = (s, id) => s.edges.find(e => e.id === id);
const mode = (plan, id) => plan.modes.find(m => m.id === id);
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6,
  `expected ${expected}, got ${actual}`);

// Keep all real campus links and switches, but restrict which workers may lend.
function only(...hosts) {
  const s = campus();
  for (const n of s.nodes) n.trusted = n.id === s.origin || hosts.includes(n.id);
  return s;
}

function checkPlan(s, result) {
  assert.deepEqual(result.modes.map(m => m.id).sort(), ["boost", "local", "rpc", "split"]);
  const feasible = [];
  for (const m of result.modes) {
    if (m.blocker) {
      assert.equal(m.totalMs, null, m.id);
      assert.ok(m.blocker.trim().length);
      continue;
    }
    feasible.push(m);
    const values = ["compute", "cold", "queue", "transfer", "sync", "jitter"].map(k => m.parts[k]);
    assert.ok(values.every(n => Number.isFinite(n) && n >= 0), m.id);
    assert.ok(m.parts.compute > 0);
    close(m.totalMs, values.reduce((sum, n) => sum + n, 0));
    if (m.id === "local") {
      assert.deepEqual(m.hosts, [s.origin]);
      assert.equal(m.legs.length, 0);
      assert.equal(m.parts.transfer + m.parts.sync + m.parts.jitter, 0);
      continue;
    }
    assert.equal(m.hosts.length, m.id === "split" ? 2 : 1);
    assert.equal(new Set(m.hosts).size, m.hosts.length);
    assert.ok(m.hosts.every(id => id !== s.origin && node(s, id)?.trusted));
    // Each highlighted hop must be traversable on the edited map. An endpoint
    // with two NICs is never a transit router, even in the two-stage plan.
    const endpoints = [s.origin];
    for (const { path, edgeIds } of m.legs) {
      assert.equal(path[0], endpoints.at(-1));
      assert.equal(edgeIds.length, path.length - 1);
      assert.ok(path.slice(1, -1).every(id => !node(s, id)));
      assert.ok(path.every(id => !s.disabled.has(id)));
      for (const [i, id] of edgeIds.entries()) {
        const e = edge(s, id);
        assert.ok(e?.enabled && e.loss < 100, id);
        assert.deepEqual([e.from, e.to].sort(), path.slice(i, i + 2).sort());
      }
      endpoints.push(path.at(-1));
    }
    assert.equal(endpoints.at(-1), s.origin);
    assert.ok(m.hosts.every(id => endpoints.includes(id)));
  }
  if (!feasible.length) assert.equal(result.winner, null);
  else assert.equal(mode(result, result.winner)?.totalMs, Math.min(...feasible.map(m => m.totalMs)));
}

test("four presets have distinct winners with reproducible routes and additive costs", () => {
  const s = campus();
  const initial = structuredClone(s);
  for (const [name, winner] of Object.entries({
    default: "boost", chat: "rpc", unstable: "local", split: "split",
  })) {
    const options = structuredClone(modePresets[name]);
    const result = planModes(s, options);
    assert.equal(result.winner, winner, name);
    checkPlan(s, result);
    assert.deepEqual(result, planModes(s, options));
    assert.deepEqual(options, modePresets[name]);
    assert.deepEqual(s, initial);
  }
});

test("all four modes can win on one unchanged campus without disqualifying a rival", () => {
  const s = campus();
  const opts = { ...modePresets.default };
  // One change per step. No capacity reduction or forced selection.
  for (const [patch, winner] of [
    [{}, "boost"], [{ sync: 32 }, "rpc"], [{ queue: 200 }, "split"],
    [{ remoteDelay: 500 }, "local"],
  ]) {
    Object.assign(opts, patch);
    const result = planModes(s, opts);
    checkPlan(s, result);
    assert.ok(result.modes.every(m => !m.blocker));
    assert.equal(result.winner, winner);
  }
});

test("changing only synchronization or only jitter can flip the same task", () => {
  const s = campus();
  const opts = modePresets.default;
  const baseline = planModes(s, opts);
  for (const [key, max] of [["sync", 128], ["jitter", 80]]) {
    const winners = scanModes(s, opts, key);
    assert.equal(winners.length, max + 1);
    assert.ok(new Set(winners).size > 1, key);
    assert.ok(winners.every(Boolean), key);
    for (let i = 0; i <= max; i++) {
      const result = planModes(s, { ...opts, [key]: i });
      assert.equal(winners[i], result.winner, `${key}=${i}`);
      assert.equal(mode(result, "local").totalMs, mode(baseline, "local").totalMs);
      if (key === "sync") {
        for (const id of ["rpc", "split"])
          assert.equal(mode(result, id).totalMs, mode(baseline, id).totalMs);
      }
    }
  }
  // In a busy remote pool, access jitter alone first favors one request
  // over repeated remote calls, then makes the local GPU cheaper than both.
  const busy = scanModes(s, modePresets.unstable, "jitter");
  assert.deepEqual(busy.filter((id, i) => id !== busy[i - 1]), ["boost", "rpc", "local"]);
});

test("one direct link separates bytes, synchronous RTTs, jitter margin and queue time", () => {
  const s = only("F");
  const link = { ...newEdge("direct", "A", "F"), rtt: 5, jitter: 0 };
  s.edges = [link];
  const measure = patch => planModes(s, {
    ...modePresets.default, sync: 4, jitter: 2, queue: 160, remoteDelay: 15, ...patch,
  });
  const first = measure({});
  const boost = mode(first, "boost"), rpc = mode(first, "rpc");
  // 1 MB request and 0.04 MB reply share a 1 Gbit/s link, with no retransmits.
  for (const m of [boost, rpc]) {
    close(m.parts.transfer, 8.32);
    close(m.parts.compute, 520 * 0.13);
    close(m.parts.cold, 0);
  }
  close(boost.parts.sync, 5 * 5);
  close(rpc.parts.sync, 5);
  close(boost.parts.jitter, 5 * 2);
  close(rpc.parts.jitter, 2);
  close(boost.parts.queue, 15);
  close(rpc.parts.queue, 175);
  close(mode(measure({ sync: 5 }), "boost").totalMs - boost.totalMs, 5 + 2);
  close(mode(measure({ jitter: 3 }), "boost").totalMs - boost.totalMs, 5);
  close(mode(measure({ jitter: 3 }), "rpc").totalMs - rpc.totalMs, 1);
  link.busy = 50;
  close(mode(measure({}), "boost").parts.transfer, 16.64);
  link.loss = 5;
  assert.ok(mode(measure({}), "boost").totalMs > boost.totalMs + 8.32);
  link.loss = 0;
  link.jitter = 10;
  assert.ok(mode(measure({}), "rpc").parts.jitter > rpc.parts.jitter);
});

test("split requires two 4 GiB workers and pays one activation round trip per generated token", () => {
  const s = only("F", "G");
  const options = { ...modePresets.default, jitter: 0, vram: 4, remoteDelay: 0 };
  const plan = () => planModes(s, options);
  for (const e of s.edges) Object.assign(e, { jitter: 0, rtt: 1, loss: 0 });
  const result = plan();
  checkPlan(s, result);
  assert.equal(result.winner, "split");
  assert.ok(result.modes.every(m => m.id === "split" || m.blocker));
  const split = mode(result, "split");
  assert.deepEqual([...split.hosts].sort(), ["F", "G"]);
  assert.equal(split.legs.length, 4);
  // Five hops from A, then 32 serial activation exchanges across F-S2-G.
  close(split.parts.sync, 5 + 32 * 2);
  // Prefill plus 31 new inputs, not 32 full prompt transfers. The last
  // decoded token is output only. Each 4-byte answer crosses the cut back.
  const app = 1.04 * 8000 * (2 / 1000 + 2 / 2500 + 1 / 1200);
  const interstage = ((128 + 31) * 8192 + 32 * 4) * 8 * 2 / 1e6;
  close(split.parts.transfer, app + interstage);
  close(split.parts.compute, 260 * (0.13 + 0.21));
  close(split.parts.cold, 65);
  node(s, "F").coldMs = 25;
  close(mode(plan(), "split").parts.cold, 65);
  // Do not pool spare VRAM across an eligible worker and an undersized one.
  for (const id of ["F", "G"]) {
    const n = node(s, id);
    const initial = { ...n };
    for (const patch of [
      { gib: 3 }, { online: false }, { plugged: false }, { trusted: false },
      { wh: 0 }, { writeMiB: 0 }, { startHour: 18, endHour: 5 },
      { untilMs: split.totalMs + n.guardMs - 1 },
    ]) {
      Object.assign(n, patch);
      assert.equal(plan().winner, null, id + " " + JSON.stringify(patch));
      Object.assign(n, initial);
    }
  }
  s.disabled.add("R2");
  assert.equal(plan().winner, null);
});

test("edited backbone reroutes through R5, partitions R2 and accepts a new direct link", () => {
  const s = only("F");
  const rpc = () => mode(planModes(s, modePresets.default), "rpc");
  const first = rpc();
  assert.deepEqual(first.legs[0].path, ["A", "S1", "R1", "R2", "S2", "F"]);
  edge(s, "L30").enabled = false;
  const detour = rpc();
  assert.ok(detour.legs[0].path.includes("R5"));
  assert.ok(detour.totalMs > first.totalMs);
  s.disabled.add("R2");
  assert.ok(rpc().blocker);
  const direct = newEdge("L38", "F", "A");
  s.edges.push(direct);
  assert.deepEqual(rpc().legs[0].path, ["A", "F"]);
  assert.ok(rpc().totalMs < first.totalMs);
  direct.loss = 100;
  assert.ok(rpc().blocker);
});

test("the same worker can prefer bandwidth for RPC and low RTT for repeated synchronization", () => {
  const s = only("F");
  s.edges = [
    { ...newEdge("wide", "F", "A"), rtt: 10, jitter: 0, mbps: 1000 },
    { ...newEdge("quick", "A", "F"), rtt: 1, jitter: 0, mbps: 100 },
  ];
  const plan = planModes(s, { ...modePresets.chat, jitter: 0 });
  for (const leg of mode(plan, "rpc").legs) assert.deepEqual(leg.edgeIds, ["wide"]);
  for (const leg of mode(plan, "boost").legs) assert.deepEqual(leg.edgeIds, ["quick"]);
  close(mode(plan, "rpc").parts.transfer, 8.32);
  close(mode(plan, "boost").parts.transfer, 83.2);
});

test("a dual-homed endpoint is a possible destination but cannot join two LANs", () => {
  const s = only("B");
  const rpc = () => mode(planModes(s, modePresets.default), "rpc");
  edge(s, "L2").enabled = false;
  assert.deepEqual(rpc().legs[0].path, ["A", "S1", "P1", "B"]);
  edge(s, "L2").enabled = true;
  edge(s, "L22").enabled = false; // P1 to S1 is down. B still has both NICs.
  node(s, "B").trusted = false;
  Object.assign(node(s, "C"), { plugged: true, trusted: true });
  assert.ok(rpc().blocker, "C cannot be reached via A-S1-B-P1-C");
  edge(s, "L22").enabled = true;
  assert.deepEqual(rpc().legs[0].path, ["A", "S1", "P1", "C"]);
});

test("an offline client or a fully ineligible campus produces no fictitious winner", () => {
  const s = campus();
  node(s, "A").online = false;
  for (const options of [modePresets.default, modePresets.split]) {
    const result = planModes(s, options);
    checkPlan(s, result);
    assert.equal(result.winner, null);
  }
  node(s, "A").online = true;
  for (const n of s.nodes) n.gib = 0;
  const result = planModes(s, modePresets.default);
  checkPlan(s, result);
  assert.equal(result.winner, null);
  assert.ok(scanModes(s, modePresets.default, "sync").every(id => id === null));
});

test("invalid inputs cannot silently give a winner or a misleading scan", () => {
  const s = campus();
  for (const patch of [
    { sync: 0.5 }, { sync: -1 }, { sync: 129 }, { jitter: NaN }, { jitter: 81 },
    { queue: -1 }, { remoteDelay: Infinity }, { vram: 0 },
  ]) assert.throws(() => planModes(s, patch), RangeError);
  assert.throws(() => scanModes(s, modePresets.default, "typo"), RangeError);
});
