import test from "node:test";
import assert from "node:assert/strict";
import {setup,replay,newEdge,scenarios} from "./topology.mjs";

test("fix the task and compare a clear trunk, an extra router, and a partition",()=>{
  const chosen=state=>{
    const j=replay(state).jobs[0];return j.routes.find(r=>r.id===j.selected);
  };
  assert.deepEqual(chosen(setup()).path,["A","S1","R1","R2","S2","E"]);
  const busy=setup("traffic");
  assert.deepEqual(chosen(busy).path,["A","S1","R1","R3","R2","S2","E"]);
  const cut=setup("cut");
  assert.ok(!chosen(cut).path.includes("R2"));
  cut.edges.push(newEdge("L18","A","E"));
  assert.deepEqual(chosen(cut).path,["A","E"]);
});

test("every preset is reproducible and never schedules blocked or unreachable candidates",()=>{
  for(const key of Object.keys(scenarios)){
    const state=setup(key), trace=replay(state);
    assert.deepEqual(trace,replay(state));
    for(const job of trace.jobs){
      assert.equal(job.routes.length,8);
      const best=job.routes.filter(r=>!r.blocker).sort((a,b)=>a.finishMs-b.finishMs)[0];
      assert.equal(job.selected,best.id);
      assert.ok(Math.abs(best.finishMs-job.atMs-best.networkMs-best.computeMs-best.coldMs-best.queueMs)<1e-6);
      assert.ok(best.path.slice(1,-1).every(id=>id.length>1));
    }
  }
});
test("resources, foreground and local time can reverse the chosen host",()=>{
  const state=setup("return");
  assert.equal(replay(state).jobs[0].selected,"E");
  state.nodes[4].untilMs=550;
  assert.equal(replay(state).jobs[0].routes[4].blocker,"DRAIN");
  const limit=setup("budget");
  assert.equal(replay(limit).jobs[0].selected,"H");
  limit.requirements.utcHour=14;
  assert.equal(replay(limit).jobs[0].selected,"E");
  limit.requirements.gib=100;
  assert.ok(replay(limit).jobs.every(j=>j.selected===null&&j.segments.length===0));
});
test("simultaneous jobs contend for a shared link and CPU",()=>{
  const s=setup();s.interval=0;s.count=12;
  const trace=replay(s);
  assert.ok(trace.links.some(l=>l.queueMs>0));
  assert.ok(trace.jobs.some(j=>j.routes.find(r=>r.id===j.selected).queueMs>0));
});
