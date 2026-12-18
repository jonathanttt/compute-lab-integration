import test from "node:test";
import assert from "node:assert/strict";
import {catalogRows} from "./net-catalog.mjs";
import {setup, replay} from "./topology.mjs";

const rows = (s, i = 0) => catalogRows(s, replay(s), i);

test("six fictional presets leave topology, batch and custom thresholds intact", () => {
  const s = setup();
  const original = structuredClone(s);
  const data = rows(s);
  assert.deepEqual(data.map(r => r.gib), [4, 8, 12, 16, 24, 48]);
  assert.deepEqual(data.map(r => r.hosts.length), [8, 7, 6, 4, 1, 0]);
  assert.deepEqual(data.filter(r => r.active).map(r => r.gib), [8]);
  assert.deepEqual(s, original);
  s.requirements.gib = 9;
  assert.ok(rows(s).every(r => !r.active));
  s.requirements.gib = 48;
  assert.equal(rows(s)[5].active, true);
  assert.equal(rows(s)[5].phase, "unavailable");
  s.nodes[4].gib = 48;
  assert.equal(rows(s)[5].selected, "E");
});

test("link cuts, permission, power, SSD and local hours affect every candidate list", () => {
  const cut = setup("cut");
  assert.deepEqual(rows(cut).map(r => r.hosts.join("")), ["ABCD", "BCD", "BD", "D", "", ""]);
  cut.disabled.clear();
  assert.deepEqual(rows(cut)[4].hosts, ["E"]);
  const limited = setup("budget");
  assert.deepEqual(rows(limited).map(r => r.hosts.join("")), ["AH", "H", "H", "", "", ""]);
  limited.requirements.utcHour = 14;
  assert.deepEqual(rows(limited)[4].hosts, ["E"]);
  limited.requirements.wh = 100;
  assert.ok(rows(limited).every(r => r.phase === "unavailable"));
});

test("warm means ready at dispatch, including a queued job still waiting on startup", () => {
  const s = setup();
  for (const n of s.nodes) n.online = n.id === "B";
  s.interval = 200;
  const report = replay(s);
  assert.equal(report.jobs[1].routes[1].coldMs, 0);
  assert.deepEqual([0, 1, 2].map(i => catalogRows(s, report, i)[1].phase), ["cold", "cold", "warm"]);
  // Returning to a previous job must not inherit warmth from its future.
  assert.equal(catalogRows(s, report, 0)[1].phase, "cold");
  s.nodes[1].coldMs = 0;
  assert.equal(rows(s)[1].phase, "warm");
});

test("an alternative VRAM threshold replays earlier dispatches before applying the guard", () => {
  const s = setup("return");
  s.requirements.gib = 48; // No active jobs, but a 24 GiB batch would reserve E.
  const report = replay(s);
  assert.ok(report.jobs.every(j => j.selected === null));
  assert.equal(catalogRows(s, report, 0)[4].phase, "warm");
  assert.equal(catalogRows(s, report, 1)[4].phase, "unavailable");
  s.nodes[4].untilMs = null;
  assert.deepEqual(rows(s, 1)[4].hosts, ["E"]);
  assert.throws(() => rows(s, s.count), RangeError);
});
