import test from "node:test";
import assert from "node:assert/strict";
import {campus} from "./campus.mjs";
import {configuration} from "./topology.mjs";
import {raceRoutes} from "./race-player.mjs";
import {runRace} from "./gpu-race.mjs";

test("campus schedulers use actual uplinks, share the last hops and can reroute",()=>{
  const state=campus();
  const [a,m]=raceRoutes(configuration(state));
  assert.deepEqual(a.path,["A","S1","R1","R2","S2","F"]);
  assert.deepEqual(m.path,["M","S3","R3","R5","R2","S2","F"]);
  assert.deepEqual(a.edgeIds.slice(-2),m.edgeIds.slice(-2));
  state.edges.find(e=>e.id==="L30").enabled=false;
  const [via]=raceRoutes(configuration(state));
  assert.ok(via.path.includes("R5"));
  assert.ok(!via.edgeIds.includes("L30"));
});

test("waiting and skipped retries do not generate packets on the map",()=>{
  const {runs}=runRace();
  const transfers=mode=>runs.find(r=>r.mode===mode).events
    .filter(e=>e.actor==="M"&&e.transfer).map(e=>e.atMs);
  assert.deepEqual(transfers("none"),[20,30]);
  for(const mode of ["reserve","lease","fence"])assert.deepEqual(transfers(mode),[20,320]);
  const parallel=runRace({capacity:32});
  for(const {events} of parallel.runs){
    assert.equal(events.find(e=>e.atMs===320).transfer,false);
  }
});
