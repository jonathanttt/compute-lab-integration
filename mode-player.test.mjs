import test from "node:test";
import assert from "node:assert/strict";
import {campus} from "./campus.mjs";
import {planModes,modePresets,scanModes} from "./mode-engine.mjs";
import {intervals,modeSteps} from "./mode-player.mjs";

test("the controls expose exact integer boundaries, including a no-service campus",()=>{
  const s=campus(),scan=(o,k)=>intervals(scanModes(s,o,k));
  assert.deepEqual(scan(modePresets.default,"sync"),[
    {start:0,end:9,id:"boost"},{start:10,end:128,id:"rpc"}]);
  assert.deepEqual(scan(modePresets.unstable,"jitter"),[
    {start:0,end:24,id:"boost"},{start:25,end:64,id:"rpc"},{start:65,end:80,id:"local"}]);
  s.nodes[0].online=false;
  assert.deepEqual(scan(modePresets.default,"sync"),[{start:0,end:128,id:null}]);
  assert.equal(modeSteps(null,modePresets.default).length,1);
});

test("each playback follows the chosen hosts and only shows real route segments",()=>{
  const s=campus();
  for(const sync of [0,32]){
    const options={...modePresets.default,sync};
    for(const r of planModes(s,options).modes){
      const steps=modeSteps(r,options);
      const segments=steps.filter(p=>p.leg);
      assert.equal(steps[0].host,"A");assert.equal(steps.at(-1).host,"A");
      assert.equal(segments.length,{local:0,rpc:2,boost:sync?4:2,split:4}[r.id]);
      let at="A";
      for(const {leg} of segments){
        assert.ok(r.legs.includes(leg));assert.equal(at,leg.path[0]);
        at=leg.path.at(-1);
      }
      assert.equal(at,"A");
      for(const who of r.hosts)assert.ok(steps.some(step=>step.host===who));
    }
  }
});
