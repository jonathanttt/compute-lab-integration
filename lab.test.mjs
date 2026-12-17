import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync, readdirSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {runLab,presets,hostBudget,probeRows} from "./lab.mjs";
import {trials} from "./evidence.mjs";

const mockHost=free=>({schema:"compute-lab.host.v1",ready:true,issue:null,
  capturedAt:"2026-01-01T00:00:00.000Z",totalMiB:40960,freeMiB:free*1024,gpuName:"CANARY"});
const trace={schema:"compute-lab.probes.v1",source:"lan",probes:Array.from({length:18},
  ()=>({ethernet:14,wifi:null,relay:null,extra:"CANARY"}))};

test("every dependency is pinned and byte-identical to the local manifest",()=>{
  const read=name=>readFileSync(new URL(name,import.meta.url));
  const sources=JSON.parse(read("sources.json"));
  const inventory=readdirSync(new URL("vendor/",import.meta.url),{recursive:true})
    .filter(x=>x.endsWith(".mjs")).map(x=>"vendor/"+x.replaceAll("\\","/")).sort();
  assert.deepEqual(sources.map(s=>s.file).sort(),inventory);
  assert.equal(new Set(inventory.map(f=>f.split("/")[1])).size,8);
  for(const s of sources){
    const [,repo,file]=s.file.split("/");
    const url=new URL(s.source);
    assert.equal(url.origin,"https://github.com");
    const [,owner,project,kind,rev,leaf]=url.pathname.split("/");
    assert.deepEqual([owner,project,kind,leaf],["jonathanttt",repo,"blob",file]);
    assert.match(rev,/^[a-f0-9]{40}$/);
    assert.equal(createHash("sha256").update(read(s.file)).digest("hex"),s.sha256);
  }
});
test("split deployment and lock cover the ordered stage plan",()=>{
  const {routing:r,execution:e,simulation}=runLab();
  assert.ok(simulation && e.verified);
  assert.equal(r.chosen,null);
  assert.deepEqual(e.stages.map(s=>[s.id,s.start,s.end]),[["near",0,4],["far",4,20]]);
  assert.deepEqual(e.descriptor.nodes.map(n=>n.deploy.machine),e.stages.map(s=>s.id));
  assert.deepEqual(e.lock.stages.map(s=>[s.layer_start,s.layer_end]),e.stages.map(s=>[s.start,s.end]));
  assert.equal(e.events.at(-1),"RELEASED");
});
test("the same small request flips placement under jitter",()=>{
  const stable=runLab(presets.remote), jitter=runLab(presets.jitter);
  assert.deepEqual([stable.routing.activePath,stable.routing.chosen],["ethernet","far"]);
  assert.deepEqual([jitter.routing.activePath,jitter.routing.chosen],["wifi","near"]);
  assert.equal(jitter.execution.mode,"single");
  assert.equal(jitter.execution.lock,null);
});
test("foregoing near or far capacity prevents the 20 GiB split",()=>{
  for(const key of ["interrupted","down"]){
    const {execution:e}=runLab(presets[key]);
    assert.equal(e.status,"REJECTED");
    assert.equal(e.dispatched,false);
    assert.equal(e.descriptor,null);
  }
});
test("reject before send on warm error and reject after send on identity mismatch",()=>{
  for(const [k,dispatched] of [["warm",false],["mismatch",true]]){
    const e=runLab(presets[k]).execution;
    assert.equal(e.dispatched,dispatched);
    assert.equal(e.verified,false);
    assert.equal(e.events.at(-1),"RELEASED");
  }
});
test("batch transfer crosses the five-second threshold with sufficient goodput",()=>{
  const e=runLab(presets.migrate).execution;
  assert.equal(e.migration.action,"RESTORE");
  assert.equal(e.migration.savedSeconds,11);
  assert.equal(runLab({...presets.migrate,farMbps:240}).execution.migration.action,"STAY");
});
test("snapshots reserve headroom and traces only project known fields",()=>{
  const result=runLab({}, {near:mockHost(14),far:mockHost(18),trace});
  assert.equal(result.execution.mode,"split");
  assert.equal(result.routing.replay.windows,0);
  assert.equal(result.routing.rttMs,14);
  assert.equal(result.inputs.rtt,"lan");
  assert.equal(hostBudget(mockHost(40)),32);
  assert.ok(!JSON.stringify(result).includes("CANARY"));
  assert.ok(!JSON.stringify(probeRows(trace)).includes("CANARY"));
});
test("bad reports cannot silently become synthetic inputs",()=>{
  for(const k of ["near","far","trace"])for(const x of [null,0,false,"",{}]){
    assert.throws(()=>runLab({},{[k]:x}));
  }
  for(const capturedAt of [1,["2026"],"2026-02-31T00:00:00.000Z"]){
    assert.throws(()=>hostBudget({...mockHost(8),capturedAt}));
  }
  assert.throws(()=>hostBudget({...mockHost(8),ready:false,issue:"WINDOWS_CODE_43"}),/WINDOWS_CODE_43/);
  assert.throws(()=>hostBudget(mockHost(2)),/INSUFFICIENT/);
  assert.throws(()=>probeRows({...trace,probes:trace.probes.slice(1)}));
});
test("CLI rejects malformed or duplicate flags before replaying any input",()=>{
  for(const args of [["--probes"," "],["--hosts","a","--preset","split","b"],["--preset","down","--preset","warm"]]){
    const result=spawnSync(process.execPath,["demo.mjs",...args],{cwd:new URL(".",import.meta.url),encoding:"utf8"});
    assert.equal(result.status,1);
    assert.match(result.stderr,/INVALID_ARGUMENT/);
    assert.equal(result.stdout,"");
  }
});
test("recorded CPU sample has five final requests and the reported median",()=>{
  assert.equal(trials.length,5);
  assert.ok(trials.every(t=>t.tokens===24&&t.selected===2&&t.firstMs>t.secondMs&&t.wallMs>=t.decodeMs));
  assert.equal(trials.map(t=>t.wallMs).sort((a,b)=>a-b)[2],19.496);
});
