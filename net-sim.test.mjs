import test from "node:test";
import assert from "node:assert/strict";
import { simulate } from "./net-sim.mjs";

const host = (id, opts = {}) => ({
  id, factor: 1, coldMs: 0, untilMs: null, guardMs: 0, blocked: null, ...opts,
});
const edge = (from, to, opts = {}) => ({
  id: from + to, from, to, kind: "eth", rtt: 10, jitter: 0,
  loss: 0, mbps: 80, enabled: true, ...opts,
});
const task = (opts = {}) => ({ kind: "short", atMs: 0, baseMs: 100, mb: 1, replyMb: 0.1, ...opts });
const config = (opts = {}) => ({
  origin: "A", seed: 42, nodes: [host("A", { blocked: "POWER" }), host("B")],
  edges: [edge("A", "B")], tasks: [task()], ...opts,
});
const to = (job, id) => job.routes.find(r => r.id === id);

test("B pays load once, link and CPU wait are separate, and return traffic leaves CPU free", () => {
  const { jobs, links } = simulate(config({
    nodes: [host("A", { blocked: "POWER" }), host("B", { coldMs: 20 })],
    tasks: [task(), task(), task({ atMs: 500 })],
  }));
  const [first, second, third] = jobs.map(j => to(j, "B"));
  assert.equal(first.uploadMs, 105);
  assert.equal(first.replyMs, 15);
  assert.equal(first.startMs, 125);
  assert.equal(first.finishMs, 240);
  assert.equal(second.coldMs, 0);
  assert.equal(second.linkQueueMs, 100);
  assert.equal(second.queueMs, 20);
  assert.equal(second.startMs, 225);
  assert.equal(second.finishMs, 340);
  assert.equal(third.queueMs, 0);
  assert.equal(third.linkQueueMs, 0);
  assert.equal(third.finishMs, 720);
  assert.deepEqual(links, [{ id: "AB", uses: 3, bytes: 3300000, retries: 0, busyMs: 330, queueMs: 100 }]);
});

test("only selected candidates spend resources, and in-flight work changes the next choice", () => {
  const { jobs, links } = simulate(config({
    nodes: [host("A", { factor: 1.5 }), host("B", { coldMs: 5 })],
    tasks: [task(), task()],
  }));
  assert.deepEqual(jobs.map(j => j.selected), ["A", "B"]);
  assert.equal(to(jobs[1], "A").queueMs, 150);
  assert.equal(to(jobs[1], "B").coldMs, 5);
  assert.equal(to(jobs[1], "B").linkQueueMs, 0);
  assert.equal(links[0].uses, 1);
});

test("scheduled upload beats idle slower link, then a parallel link wins when first is busy", () => {
  const { jobs, links } = simulate(config({
    edges: [edge("A", "B"), edge("B", "A", { kind: "wifi", mbps: 60, id: "backup" })],
    tasks: [task(), task()],
  }));
  assert.deepEqual(to(jobs[0], "B").edgeIds, ["AB"]);
  assert.deepEqual(to(jobs[1], "B").edgeIds, ["backup"]);
  assert.deepEqual(links.map(l => l.uses), [1, 1]);
});

test("eight hosts, two routers, switches and APs, no hidden transit through another worker", () => {
  const nodes = [..."ABCDEFGH"].map(id => host(id, { blocked: id === "H" ? null : "VRAM" }));
  const edges = [
    edge("A", "S1"), edge("S1", "B"), edge("S1", "C"), edge("S1", "D"),
    edge("A", "AP1", { kind: "wifi", mbps: 10 }), edge("AP1", "R1"), edge("S1", "R1"),
    edge("R1", "R2", { kind: "wan" }), edge("R2", "S2"), edge("R2", "AP2"),
    edge("S2", "E"), edge("S2", "F"), edge("S2", "G"), edge("S2", "H"),
    edge("AP2", "H", { kind: "wifi", mbps: 10 }), edge("B", "H"), edge("A", "H", { enabled: false }),
  ];
  const { jobs, links } = simulate(config({ nodes, edges }));
  assert.deepEqual(to(jobs[0], "H").path, ["A", "S1", "R1", "R2", "S2", "H"]);
  assert.equal(to(jobs[0], "H").networkMs, 600);
  assert.equal(links.filter(l => l.uses === 1).length, 5);
  edges[7].enabled = false;
  const stopped = simulate(config({ nodes, edges }));
  assert.equal(stopped.jobs[0].selected, null);
  assert.equal(to(stopped.jobs[0], "H").blocker, "NO_PATH");
  assert.deepEqual(to(stopped.jobs[0], "H").path, []);
  assert.equal(to(stopped.jobs[0], "H").finishMs, null);
  assert.ok(stopped.links.every(l => !l.uses && !l.busyMs));
});

test("a short response fits before an existing future reservation on a shared trunk", () => {
  const { jobs } = simulate(config({
    nodes: [host("A", { blocked: "VRAM" }), host("B"), host("C", { factor: 1.1 })],
    edges: [edge("A", "S"), edge("S", "B"), edge("S", "C")],
    tasks: [task({ kind: "long", baseMs: 1500 }), task({ baseMs: 10 })],
  }));
  assert.deepEqual(jobs.map(j => j.selected), ["B", "C"]);
  const c = to(jobs[1], "C");
  assert.equal(c.linkQueueMs, 100);
  assert.equal(c.replyMs, 30);
  assert.ok(c.finishMs < to(jobs[0], "B").finishMs);
});

test("segments include per-hop waits and trace exactly the same edges in reverse after compute", () => {
  const { jobs } = simulate(config({
    edges: [edge("S1", "A"), edge("S1", "R"), edge("B", "R", { loss: 10, jitter: 3 })],
    tasks: [task({ atMs: 10 }), task({ atMs: 30 })],
  }));
  assert.equal(jobs[1].segments[0].queueMs, 80);
  for (const job of jobs) {
    const route = to(job, job.selected);
    const hops = job.segments;
    assert.deepEqual(hops.map(h => h.id), ["S1A", "S1R", "BR", "BR", "S1R", "S1A"]);
    assert.deepEqual(hops.map(h => h.reply), [false, false, false, true, true, true]);
    assert.deepEqual(hops.map(h => h.from), ["A", "S1", "R", "B", "R", "S1"]);
    assert.deepEqual(hops.map(h => h.to), ["S1", "R", "B", "R", "S1", "A"]);
    assert.equal(hops[0].departMs, job.atMs);
    assert.equal(hops[2].arriveMs, job.atMs + route.uploadMs);
    assert.equal(hops[3].departMs, route.startMs + route.computeMs);
    assert.equal(hops[5].arriveMs, route.finishMs);
    for (const i of [1, 2, 4, 5]) assert.equal(hops[i].departMs, hops[i - 1].arriveMs);
    assert.equal(hops.reduce((v, s) => v + s.queueMs, 0), route.linkQueueMs);
    assert.equal(hops.reduce((v, s) => v + s.retries, 0), route.retries);
  }
});

test("a local job or rejected batch has no network segments", () => {
  const local = simulate(config({ nodes: [host("A"), host("B")] }));
  assert.equal(local.jobs[0].selected, "A");
  assert.deepEqual(local.jobs[0].segments, []);
  const stopped = simulate(config({
    nodes: [host("A", { blocked: "POWER" }), host("B", { blocked: "VRAM" })],
    tasks: [task(), task()],
  }));
  for (const job of stopped.jobs) {
    assert.equal(job.selected, null);
    assert.deepEqual(job.segments, []);
    assert.deepEqual(job.routes.map(r => r.blocker), ["POWER", "VRAM"]);
  }
  assert.ok(stopped.links.every(l => l.uses === 0 && l.busyMs === 0));
});

test("foreground guard includes return time and forbids new work at the cutoff", () => {
  const { jobs, links } = simulate(config({
    nodes: [host("A", { blocked: "SSD" }), host("B", { guardMs: 20, untilMs: 240 })],
    tasks: [task(), task(), task({ atMs: 240 })],
  }));
  assert.deepEqual(jobs.map(j => j.selected), ["B", null, null]);
  assert.deepEqual(jobs.map(j => to(j, "B").blocker), [null, "DRAIN", "FOREGROUND"]);
  assert.equal(to(jobs[1], "A").blocker, "SSD");
  assert.equal(links[0].uses, 1);
});

test("randomized jitter and packet recovery are seeded, charged, and isolated by edge", () => {
  const cfg = config({ edges: [edge("A", "B", { jitter: 8, loss: 10 })] });
  const before = structuredClone(cfg);
  const result = simulate(cfg);
  assert.deepEqual(result, simulate(cfg));
  assert.deepEqual(cfg, before);
  assert.notDeepEqual(result, simulate({ ...cfg, seed: 123 }));
  assert.equal(result.jobs[0].selected, "B");
  assert.ok(result.links[0].retries > 0);
  assert.ok(result.links[0].bytes > 1100000);
  assert.ok(result.links[0].busyMs > 110);
  assert.deepEqual(result.jobs, simulate({ ...cfg, edges: [edge("R", "S"), ...cfg.edges] }).jobs);
  for (const loss of [99.99, 100]) {
    const { jobs, links } = simulate(config({ edges: [edge("A", "B", { loss })] }));
    assert.equal(to(jobs[0], "B").blocker, "NO_PATH");
    assert.equal(links[0].uses, 0);
  }
});

test("reject malformed configs, duplicate IDs and time travel", () => {
  for (const patch of [
    { seed: -1 }, { nodes: [] }, { origin: "S1" }, { nodes: [host("A"), host("A")] },
    { nodes: [host("A", { factor: NaN })] }, { nodes: [host("A", { untilMs: -1 })] },
    { edges: [edge("A", "A")] }, { edges: [edge("A", "B"), edge("A", "B")] },
    { edges: [edge("A", "B", { enabled: 1 })] }, { edges: [edge("A", "B", { loss: 101 })] },
    { edges: [edge("A", "B", { mbps: 0 })] }, { tasks: [task({ atMs: 1 }), task()] },
    { tasks: [task({ mb: Infinity })] }, { tasks: [task({ baseMs: -1 })] },
  ]) assert.throws(() => simulate(config(patch)), RangeError);
});
