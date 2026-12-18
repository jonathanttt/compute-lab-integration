import test from "node:test";
import assert from "node:assert/strict";
import {indexStats} from "./net-stats.mjs";
import {setup, replay, scenarios} from "./topology.mjs";

test("count operational links separately from admission and host availability",()=>{
  const state=setup();
  state.nodes[1].online=false;
  state.nodes[2].trusted=false;
  state.edges[0].loss=100;
  state.edges.at(-1).enabled=false;
  const infra=state.edges.flatMap(e=>[e.from,e.to]).find(id=>!state.nodes.some(n=>n.id===id));
  state.disabled.add(infra);
  const report=replay(state);
  const stats=indexStats(state,report)(0,0);
  assert.equal(stats.hosts,state.nodes.length);
  assert.equal(stats.online,state.nodes.length-1);
  assert.equal(stats.links,state.edges.length);
  const down=new Set([infra,state.nodes[1].id]);
  assert.equal(stats.active,state.edges.filter(e=>e.enabled&&e.loss<100&&!down.has(e.from)&&!down.has(e.to)).length);
});

test("eligibility and summed capacity follow the selected request across all presets",()=>{
  for(const key of Object.keys(scenarios)){
    const state=setup(key),report=replay(state),read=indexStats(state,report);
    report.jobs.forEach((job,i)=>{
      const allowed=state.nodes.filter(n=>job.routes.find(r=>r.id===n.id).blocker===null);
      const stats=read(i,job.atMs);
      assert.equal(stats.eligible,allowed.length);
      assert.equal(stats.gib,allowed.reduce((total,n)=>total+n.gib,0));
    });
  }
});

test("replay observes all simultaneous tasks even while inspecting the first one",()=>{
  const state=setup();
  Object.assign(state,{count:32,interval:0});
  const report=replay(state),read=indexStats(state,report);
  assert.equal(read(0,0).inFlight,state.count);
  const routes=report.jobs.map(j=>j.routes.find(r=>r.id===j.selected));
  assert.ok(routes.some(r=>r.queueMs>0));
  const instants=routes.flatMap(r=>[r.uploadMs,r.startMs-r.coldMs,r.startMs,r.finishMs]);
  for(const t of instants.reverse()){
    const stats=read(0,t);
    assert.equal(stats.completed,routes.filter(r=>r.finishMs<=t).length);
    assert.equal(stats.inFlight,state.count-stats.completed);
    assert.equal(stats.queued,routes.filter(r=>r.queueMs>0&&t>=r.uploadMs&&t<r.startMs-r.coldMs).length);
    assert.ok(stats.queued<=stats.inFlight);
  }
});

test("network transit, startup and reply time stay outside the compute queue",()=>{
  const state={nodes:[{id:"Z",online:true,gib:10.5}],edges:[],disabled:new Set()};
  const job={atMs:5,selected:"Z",routes:[{id:"Z",blocker:null,uploadMs:8,queueMs:4,coldMs:10,startMs:27,finishMs:41}]};
  const read=indexStats(state,{jobs:[job]});
  for(const [t,inFlight,queued,completed] of [
    [4,0,0,0],[5,1,0,0],[12,1,0,0],[13,1,1,0],[16,1,1,0],[17,1,0,0],
    [27,1,0,0],[40,1,0,0],[41,0,0,1],[42,0,0,1],[15,1,1,0]
  ]){
    const s=read(0,t);
    assert.equal(s.gib,10.5);
    assert.deepEqual([s.inFlight,s.queued,s.completed],[inFlight,queued,completed]);
  }
});

test("unarrived and rejected tasks never count as successful or in flight",()=>{
  const state=setup();
  state.requirements.gib=1000;
  Object.assign(state,{count:3,interval:50});
  const read=indexStats(state,replay(state));
  for(const [t,n] of [[0,1],[49,1],[50,2],[99,2],[100,3],[0,1]]){
    const s=read(0,t);
    assert.deepEqual([s.inFlight,s.queued,s.completed,s.eligible,s.gib,s.rejected],[0,0,0,0,0,n]);
    assert.equal(s.total,3);
  }
});
