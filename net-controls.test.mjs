import test from "node:test";
import assert from "node:assert/strict";
import {nodeDefaults, prepareNode, prepareEdge} from "./net-controls.mjs";
import {simulate} from "./net-sim.mjs";

const requirements = {gib: 8, wh: 0.2, writeMiB: 16, utcHour: 6};
const cable = {id: "L", from: "A", to: "B", kind: "eth", rtt: 2, jitter: 0, loss: 0, mbps: 100};
const worker = patch => prepareNode({...nodeDefaults("B"), ...patch}, requirements);

test("node budgets compare the whole batch, accept exact fits and reject missing permissions", () => {
  const a = nodeDefaults("A");
  a.online = false;
  assert.equal(nodeDefaults("A").online, true);
  assert.deepEqual(worker({gib: 8, wh: 0.2, writeMiB: 16}), {
    id: "B", factor: 1, coldMs: 0, untilMs: null, guardMs: 100, blocked: null,
  });
  for (const [patch, reason] of [
    [{online: false}, "主機離線"], [{trusted: undefined}, "未信任"],
    [{plugged: false}, "未接電源"], [{gib: 7}, "顯存不足"],
    [{wh: 0.199}, "電量預算不足"], [{writeMiB: 15}, "SSD 寫入額度不足"],
    [{untilMs: 0}, "前景使用中"], [{untilMs: 100}, "已到交班時間"],
  ]) assert.equal(worker(patch).blocked, reason);
  assert.equal(worker({untilMs: 101}).blocked, null);
});

test("local lending hours wrap midnight, include the start and exclude the end", () => {
  const night = (utcOffset, startHour = 20, endHour = 8) =>
    worker({utcOffset, startHour, endHour}).blocked;
  assert.equal(night(-10), null); // 20:00 the previous day
  assert.equal(night(-10.25), "非借用時段");
  assert.equal(night(1.75), null);
  assert.equal(night(2), "非借用時段");
  assert.equal(night(8, 14, 15), null);
  assert.equal(night(9, 14, 15), "非借用時段");
  assert.equal(night(14, 8, 8), null);
});

test("link occupation is applied once to raw Mbps and never to loss or RTT", () => {
  const raw = Object.freeze({...cable, busy: 35, jitter: 3, loss: 4});
  assert.deepEqual(prepareEdge(raw), {...cable, mbps: 65, jitter: 3, loss: 4, enabled: true});
  assert.equal(prepareEdge(raw).mbps, 65);
  assert.equal(prepareEdge({...cable, mbps: 0.1, busy: 99}).mbps, 0.001);
  assert.equal(prepareEdge({...cable, enabled: false}).enabled, false);
});

test("malformed inputs never silently produce a valid route", () => {
  for (const patch of [
    {factor: 0}, {coldMs: -1}, {untilMs: undefined}, {guardMs: NaN}, {gib: "8"},
    {writeMiB: Infinity}, {utcOffset: 8.1}, {startHour: 24}, {endHour: 8.5},
  ]) assert.throws(() => worker(patch));
  for (const patch of [{wh: -1}, {utcHour: 24}, {gib: null}, {writeMiB: undefined}])
    assert.throws(() => prepareNode(nodeDefaults("A"), {...requirements, ...patch}));
  for (const patch of [
    {enabled: null}, {kind: "constructor"}, {mbps: 0}, {loss: 101},
    {busy: 100}, {rtt: NaN}, {jitter: -1}, {busy: null},
  ]) assert.throws(() => prepareEdge({...cable, ...patch}));
});

test("cold start, residual bandwidth and guard all count toward the foreground cutoff", () => {
  const run = (link, cutoff) => simulate({
    nodes: [prepareNode({...nodeDefaults("A"), gib: 4}, requirements),
      worker({untilMs: cutoff, guardMs: 10, coldMs: 20, factor: 0.5})],
    edges: [prepareEdge({...cable, ...link})], origin: "A", seed: 1,
    tasks: [{kind: "short", atMs: 0, mb: 1, replyMb: 0, baseMs: 100}],
  }).jobs[0];
  // 2 ms RTT + 80 ms upload + 20 ms cold start + 50 ms inference + 10 ms guard.
  assert.equal(run({}, 162).selected, "B");
  assert.equal(run({}, 161).routes[1].blocker, "DRAIN");
  assert.equal(run({busy: 50}, 162).selected, null);
  assert.equal(run({loss: 100}, 162).routes[1].blocker, "NO_PATH");
  assert.equal(run({enabled: false}, 162).selected, null);
});
