import test from "node:test";
import assert from "node:assert/strict";
import {runRace} from "./gpu-race.mjs";

const at = (run, time) => run.events.find(e => e.atMs === time);
const amounts = e => [e.promisedGiB, e.heldGiB, e.acceptedGiB];

test("all four policies replay the same arrivals, with consistent independent ledgers", () => {
  for (const capacity of [24, 32]) for (const delayMs of [100, 500]) {
    const args = Object.freeze({capacity, delayMs});
    const race = runRace(args);
    assert.deepEqual(race, runRace(args));
    assert.deepEqual(JSON.parse(JSON.stringify(race)), race);
    assert.deepEqual(race.runs.map(r => r.mode), ["none", "reserve", "lease", "fence"]);
    for (const run of race.runs) {
      const {events, summary} = run;
      assert.deepEqual(events.map(e => e.atMs),
        [0, 10, 20, 30, 310, 320, 10 + delayMs, 520].sort((x, y) => x - y));
      assert.deepEqual(events.map(e => e.actor), race.runs[0].events.map(e => e.actor));
      assert.deepEqual(amounts(events[0]), [0, 0, 0]);
      assert.equal(events.at(-1).title, summary.outcome);
      assert.equal(summary.oversoldGiB, Math.max(0, ...events.flatMap(amounts).map(n => n - capacity)));
      assert.ok(!summary.staleAccepted || !summary.staleRejected);
      for (const e of events) {
        assert.ok(e.heldGiB <= capacity);
        assert.equal(e.heldGiB, run.mode === "none" ? 0 : e.promisedGiB);
        if (run.mode !== "fence") assert.deepEqual([e.aToken, e.mToken], [null, null]);
      }
    }
  }
});

test("independent snapshots oversell before a single command reaches F", () => {
  const [none] = runRace().runs;
  assert.deepEqual(amounts(at(none, 20)), [32, 0, 0]);
  assert.deepEqual(amounts(at(none, 30)), [32, 0, 16]);
  assert.deepEqual(amounts(at(none, 510)), [32, 0, 32]);
  assert.equal(none.summary.oversoldGiB, 8);
  assert.equal(none.summary.staleAccepted, false);
});

test("an indefinite reservation prevents overselling but can strand idle capacity", () => {
  const [, reserve] = runRace().runs;
  assert.deepEqual(amounts(at(reserve, 320)), [16, 16, 0]);
  assert.deepEqual(amounts(at(reserve, 510)), [16, 16, 16]);
  assert.equal(reserve.summary.oversoldGiB, 0);
  assert.equal(reserve.summary.blocked, true);
  assert.match(reserve.summary.outcome, /空等/);
});

test("lease reclaim changes the grant ledger; only the fenced worker rejects a superseded start", () => {
  const [,, lease, fence] = runRace().runs;
  for (const run of [lease, fence]) {
    assert.deepEqual(amounts(at(run, 30)), [16, 16, 0]);
    assert.deepEqual(amounts(at(run, 310)), [0, 0, 0]);
    assert.deepEqual(amounts(at(run, 320)), [16, 16, 16]);
    assert.equal(run.summary.blocked, false);
  }
  assert.deepEqual(amounts(at(lease, 510)), [16, 16, 32]);
  assert.equal(lease.summary.staleAccepted, true);
  assert.equal(lease.summary.oversoldGiB, 8);
  assert.deepEqual(amounts(at(fence, 510)), [16, 16, 16]);
  assert.equal(at(fence, 20).mToken, null);
  assert.equal(at(fence, 320).mToken, 2);
  assert.equal(at(fence, 510).aToken, 1);
  assert.equal(fence.summary.staleRejected, true);
  assert.equal(fence.summary.oversoldGiB, 0);
});

test("a prompt command keeps the lease alive and M queues behind real work", () => {
  for (const run of runRace({delayMs: 100}).runs.slice(1)) {
    for (const t of [110, 310, 320, 520]) assert.deepEqual(amounts(at(run, t)), [16, 16, 16]);
    assert.equal(run.summary.blocked, true);
    assert.match(run.summary.outcome, /正常排隊/);
    assert.equal(run.summary.staleAccepted || run.summary.staleRejected, false);
  }
});

test("fencing is scoped to a slot, and an unseen newer generation cannot enforce expiry", () => {
  for (const delayMs of [100, 500]) {
    const runs = runRace({capacity: 32, delayMs}).runs;
    for (const run of runs) {
      assert.equal(run.summary.oversoldGiB, 0);
      assert.equal(run.summary.blocked, false);
      assert.equal(run.summary.staleRejected, false);
      assert.equal(run.summary.staleAccepted, delayMs === 500 && ["lease", "fence"].includes(run.mode));
    }
    const fence = runs[3];
    assert.equal(at(fence, 30).mToken, 2);
    assert.equal(at(fence, 10 + delayMs).aToken, 1);
    assert.deepEqual(amounts(at(fence, 520)), delayMs === 100 ? [32, 32, 32] : [16, 16, 32]);
  }
});

test("unsupported arrival order or capacity cannot silently invalidate the experiment", () => {
  for (const args of [{capacity: 8}, {demand: 0}, {delayMs: 300}, {leaseMs: NaN}])
    assert.throws(() => runRace(args), RangeError);
});
