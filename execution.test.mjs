import test from "node:test";
import assert from "node:assert/strict";
import { execute } from "./execution.mjs";
import { route } from "./routing.mjs";

function run(input) {
  return execute(input, route(input));
}

test("route choice survives admission without unnecessary model splitting", () => {
  for (const input of [
    { requiredGiB: 10, queueMs: 0 },
    { requiredGiB: 10, queueMs: 300 },
    { requiredGiB: 16, queueMs: 0 },
  ]) {
    const routing = route(input);
    const r = execute(input, routing);
    assert.equal(r.status, "SERVED");
    assert.equal(r.mode, "single");
    assert.deepEqual(r.stages.map(s => s.id), [routing.chosen]);
    assert.equal(r.descriptor.nodes[0].deploy.machine, routing.chosen);
    assert.equal(r.provider.target, routing.chosen === "far" ? "22".repeat(32) : "11".repeat(32));
    assert.equal(r.lock, null);
    assert.equal(r.toml, null);
    assert.ok(r.ready && r.dispatched && r.verified);
    assert.equal(r.events.at(-1), "RELEASED");
  }
});

test("split plans, Dora pins, topology lock, TOML and serving gateway agree", () => {
  for (const requiredGiB of [17, 20, 24, 28]) {
    const r = run({ requiredGiB });
    assert.equal(r.status, "SERVED");
    assert.equal(r.mode, "split");
    assert.equal(r.stages.length, 2);
    assert.equal(r.stages[0].start, 0);
    assert.equal(r.stages[0].end, r.stages[1].start);
    assert.equal(r.stages[1].end, requiredGiB);
    r.stages.forEach(({ id, start, end, mib }, i) => {
      const node = (id === "near" ? "11" : "22").repeat(32);
      assert.deepEqual(r.lock.stages[i], { node, layer_start: start, layer_end: end });
      assert.ok(r.toml.includes(node));
      assert.equal(r.descriptor.nodes[i].deploy.machine, id);
      assert.equal(mib, (end - start) * 1024);
      assert.ok(mib <= (id === "near" ? 12 : 16) * 1024);
    });
    assert.equal(r.descriptor.nodes[1].inputs.activation, "stage-0/activation");
    assert.equal(r.provider.target, r.lock.stages[0].node);
    assert.equal(r.provider.model, r.lock.model);
    assert.equal(r.migrationReason, "NO_SINGLE_HOST_FIT");
  }
});

test("the stage solver consumes the supplied capacities and link metrics", () => {
  const input = { requiredGiB: 30 };
  const routing = route(input);
  const [near, far] = routing.workers;
  near.capacityGiB = 20;
  far.capacityGiB = 10;
  far.upMbps = 100;
  far.downMbps = 200;
  far.rttMs = 5;
  const r = execute(input, routing);
  assert.equal(r.status, "SERVED");
  // 20*2 + 10*0.8 ms compute, 5 ms RTT and 20 + 10 ms transfers.
  assert.equal(r.planMs, 83);
  assert.equal(r.stages.find(s => s.id === "near").mib, 20 * 1024);
  assert.ok(run({ requiredGiB: 20, net: "relay" }).planMs > run({ requiredGiB: 20 }).planMs);
});

test("denied hosts, split shortfall and stale placement cannot dispatch", () => {
  for (const input of [
    { requiredGiB: 18, foreground: true },
    { requiredGiB: 20, plugged: false },
    { requiredGiB: 18, net: "outage" },
    { requiredGiB: 10, net: "outage", foreground: true },
    { requiredGiB: 30 },
  ]) {
    const r = run(input);
    assert.equal(r.status, "REJECTED");
    assert.equal(r.dispatched, false);
    assert.equal(r.descriptor, null);
    assert.equal(r.lock, null);
    assert.equal(r.provider, null);
  }
  const input = { requiredGiB: 10 };
  const snapshot = route(input);
  assert.equal(execute({ requiredGiB: 16 }, snapshot).reason, "STALE_PLACEMENT");
  snapshot.chosen = "far";
  snapshot.activePath = null;
  assert.equal(execute(input, snapshot).reason, "INVALID_SINGLE_PLACEMENT");
});

test("a late warm-up failure releases the whole group and never calls a provider", () => {
  const r = run({ requiredGiB: 24, failWarm: true });
  assert.equal(r.status, "WARM_FAILED");
  assert.ok(r.events.includes("WARM_" + r.stages[0].id.toUpperCase()));
  assert.equal(r.events.at(-1), "RELEASED");
  assert.equal(r.ready, false);
  assert.equal(r.dispatched, false);
  assert.equal(r.provider, null);
  assert.equal(r.migration, null);
});

test("catalog faults stop before dispatch, failed responses stop before migration", () => {
  for (const [providerFault, reason, dispatched] of [
    ["model", "MODEL_MISMATCH", false],
    ["offline", "UNAVAILABLE", false],
    ["gone", "HTTP_409", true],
    [true, "PROVIDER_MISMATCH", true],
    ["missing", "PROVIDER_MISMATCH", true],
    ["empty", "INVALID_COMPLETION", true],
  ]) {
    const r = run({ requiredGiB: 10, providerFault });
    assert.equal(r.status, "PROVIDER_FAILED");
    assert.equal(r.reason, reason);
    assert.equal(r.verified, false);
    assert.equal(r.dispatched, dispatched);
    assert.equal(r.events.filter(x => x === "SIMULATED_REQUEST").length, Number(dispatched));
    assert.equal(r.migrationReason, "NOT_SERVED");
  }
});

test("the migration estimate is separate from dispatch and uses directional MB/s", () => {
  const input = { requiredGiB: 10, queueMs: 0, farMbps: 400 };
  const fast = run(input);
  assert.equal(fast.migration.action, "RESTORE");
  const slow = run({ ...input, farMbps: 40 });
  assert.equal(slow.migration.action, "STAY");
  assert.deepEqual(slow.stages, fast.stages);
  assert.deepEqual(slow.descriptor, fast.descriptor);
  assert.equal(slow.migration.plans.find(p => p.mode === "RESTORE").transfer, 160);
  const routing = route({ ...input, queueMs: 300 });
  routing.workers[1].downMbps = 80;
  const reverse = execute(input, routing);
  assert.equal(reverse.migration.from, "far");
  assert.equal(reverse.migration.plans.find(p => p.mode === "RESTORE").transfer, 80);
  assert.equal(run({ requiredGiB: 14 }).migrationReason, "ALTERNATE_VRAM");
  assert.equal(run({ requiredGiB: 10, net: "outage" }).migrationReason, "NO_ALTERNATE_HOST");
});
