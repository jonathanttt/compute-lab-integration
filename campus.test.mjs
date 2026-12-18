import test from "node:test";
import assert from "node:assert/strict";
import { campus, campusPositions } from "./campus.mjs";
import { configuration, replay } from "./topology.mjs";

function chosen(job) {
  return job.routes.find(r => r.id === job.selected);
}

test("campus exposes 17 hosts, four access networks and a redundant WAN", () => {
  const state = campus();
  assert.deepEqual(state.nodes.map(n => n.id), [..."ABCDEFGHIJKLMNOPQ"]);
  assert.deepEqual(Object.keys(campusPositions).filter(id => id.length > 1).sort(),
    ["P1","P2","P3","P4","R1","R2","R3","R4","R5","S1","S2","S3","S4"]);
  assert.equal(state.edges.length, 37);
  assert.equal(state.next, 38);
  const vertices = new Set(state.edges.flatMap(e => [e.from, e.to]));
  assert.deepEqual(vertices, new Set(Object.keys(campusPositions)));
  const highMemory = state.nodes.filter(n => n.gib >= 32).map(n => n.gib);
  assert.deepEqual(new Set(highMemory), new Set([32, 48, 80]));
  const hosts = configuration(state).nodes;
  assert.deepEqual(hosts.filter(h => h.blocked).map(h => h.id), ["C", "I", "Q"]);
  const trace = replay(state);
  assert.deepEqual(trace, replay(campus()));
  assert.ok(trace.jobs.every(j => j.routes.length === 17 && !chosen(j).blocker));
  assert.ok(trace.jobs[0].routes.every(r => r.path.length >= 1));
  assert.equal(trace.jobs[0].routes.find(r => r.id === "H").blocker, "DRAIN");
  assert.ok(trace.jobs.some(j => chosen(j).queueMs > 0));
  assert.ok(trace.links.some(l => l.queueMs > 0));
  assert.ok(new Set(trace.jobs.map(j => j.selected)).size >= 6);
  for (const area of ["ABCDE", "FGHI", "JKLM", "NOPQ"]) {
    assert.ok(trace.jobs.some(j => area.includes(j.selected)));
  }
});

test("reroute via R5 under contention, move the job under partition, refuse impossible loans", () => {
  const state = campus();
  const first = () => chosen(replay(state).jobs[0]);
  assert.deepEqual(first().path, ["A", "S1", "R1", "R2", "S2", "F"]);
  state.edges.find(e => e.id === "L30").busy = 98;
  assert.deepEqual(first().path, ["A", "S1", "R1", "R5", "R2", "S2", "F"]);
  state.disabled.add("R2");
  assert.equal(first().id, "M");
  state.requirements.gib = 80;
  assert.ok(replay(state).jobs.every(j => j.selected === null));
  state.disabled.clear();
  assert.ok(replay(state).jobs.every(j => j.selected === "F"));
  state.requirements.gib = 81;
  assert.ok(replay(state).jobs.every(j => j.selected === null));
});

test("dual-homed B falls back to the AP, with no edits carried over to another run", () => {
  const state = campus();
  const pathToB = s => replay(s).jobs[0].routes.find(r => r.id === "B").path;
  state.edges.find(e => e.id === "L2").enabled = false;
  assert.deepEqual(pathToB(state), ["A", "S1", "P1", "B"]);
  state.disabled.add("P1");
  assert.deepEqual(pathToB(state), []);
  state.nodes[2].plugged = true;
  state.requirements.gib = 48;
  const fresh = campus();
  assert.equal(fresh.nodes[2].plugged, false);
  assert.equal(fresh.requirements.gib, 8);
  assert.deepEqual(pathToB(fresh), ["A", "S1", "B"]);
});

// Conservative 80 × 74 boxes include the caption below each icon.
test("campus labels fit the canvas and leave other links clear", () => {
  const points = Object.entries(campusPositions);
  const edges = campus().edges;
  for (const [id, [x, y]] of points) {
    assert.ok(x >= 40 && x <= 900 && y >= 37 && y <= 613, id + " bounds");
    for (const [other, [u, v]] of points) {
      if (other !== id) assert.ok(Math.abs(x-u) >= 80 || Math.abs(y-v) >= 74, id + "/" + other);
    }
    for (const {from, to} of edges) {
      if (from === id || to === id) continue;
      const [x1, y1] = campusPositions[from], [x2, y2] = campusPositions[to];
      const dx = x2 - x1, dy = y2 - y1;
      const t = Math.max(0, Math.min(1, ((x-x1)*dx + (y-y1)*dy) / (dx*dx + dy*dy)));
      // A circle containing the icon and label gives a little extra clearance.
      assert.ok(Math.hypot(x1 + t*dx - x, y1 + t*dy - y) > Math.hypot(40, 37),
        from + " to " + to + " obstructed by " + id);
    }
  }
});
