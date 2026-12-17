import test from "node:test";
import assert from "node:assert/strict";
import {runtimeSteps} from "./runtime-player.mjs";
import {recorded} from "./runtime-sample.mjs";

test("the saved Rust run passes the import checks and preserves its model output",()=>{
  const steps=runtimeSteps(recorded);
  assert.equal(steps.length,8);
  assert.equal(steps[0].text,recorded.prompt);
  assert.equal(steps.at(-1).text,recorded.completion.text);
  assert.ok(steps[5].destination.startsWith(recorded.selected+" "));
});

// Test fixture only. Two different calibrations and one missed HTTP probe.
function report() {
  const a={
    id:"A",threads:2,loadMs:200,healthMs:[4,1,1,8,1,4,6,null],
    p95Ms:8,jitterMs:4,misses:1,calibrationTokens:5,calibrationMs:15,
    decodeMs:8,estimatedMs:137
  };
  const b={
    ...a,id:"B",threads:6,healthMs:[2,4,3,1,6,8,9,0],
    p95Ms:9,jitterMs:6,misses:0,decodeMs:4,estimatedMs:80
  };
  return {
    schema:"compute-lab.rust.cpu.v1",mode:"llama.cpp-loopback",backend:"cpu",
    hosts:1,prompt:"2 + 2 = ?",modelSha256:"0".repeat(64),budget:64,workers:[a,b],
    selected:"B",completion:{text:"4",tokens:1,wallMs:22,promptMs:20,decodeMs:0,finish:"stop"},
    released:true,totalMs:900
  };
}

test("CPU replay follows the Rust report and keeps the response after cleanup",()=>{
  const input=report(),steps=runtimeSteps(input);
  assert.deepEqual(steps.map(s=>s.id),["task","load","probe","calibrate","choose","infer","verify","done"]);
  assert.equal(steps[0].text,input.prompt);
  assert.deepEqual(steps[2].rows[0].samples,[4,1,1,8,1,4,6,null]);
  assert.deepEqual(steps[4].rows.map(w=>w.chosen),[false,true]);
  assert.match(steps[5].destination,/^B /);
  assert.equal(steps.at(-1).text,input.completion.text);
  assert.deepEqual(input,report());
});

test("equal estimates keep the first worker",()=>{
  const input=report();
  input.workers[1]={...input.workers[0],id:"B",threads:6};
  assert.throws(()=>runtimeSteps(input),/INVALID_CPU_REPORT/);
  input.selected="A";
  assert.equal(runtimeSteps(input)[4].rows[0].chosen,true);
});

test("reject non-CPU, incomplete or path-bearing metadata, failed calls and impossible decisions",()=>{
  for(const patch of [
    {schema:"simulation"},{mode:"gpu"},{backend:"cuda"},{hosts:2},{budget:32},
    {prompt:" "},{prompt:"測".repeat(513)},{modelSha256:"bad hash"},{modelPath:"/private/model.gguf"},
    {released:false},{selected:"A"},{workers:[]},{totalMs:2},{totalMs:300},{totalMs:NaN}
  ])assert.throws(()=>runtimeSteps({...report(),...patch}),/INVALID_CPU_REPORT/);
  for(const patch of [
    {id:"A"},{threads:"6"},{loadMs:-1},{healthMs:[1]},{healthMs:[null,null,3,1,6,8,9,0]},
    {healthMs:[2,4,3,1,6,8,9,-1]},{p95Ms:8},{jitterMs:5},{misses:1},
    {calibrationTokens:1},{calibrationTokens:17,estimatedMs:32.75},{calibrationMs:0},{decodeMs:Infinity},{estimatedMs:81}
  ]) {
    const input=report();
    Object.assign(input.workers[1],patch);
    assert.throws(()=>runtimeSteps(input),/INVALID_CPU_REPORT/);
  }
  for(const patch of [
    {tokens:0},{tokens:65},{tokens:1.5},{text:""},{text:"a".repeat(65537)},
    {text:"\u202espoof"},{finish:"length"},{wallMs:0},{promptMs:-1},{decodeMs:null}
  ]) {
    const input=report();
    Object.assign(input.completion,patch);
    assert.throws(()=>runtimeSteps(input),/INVALID_CPU_REPORT/);
  }
});
