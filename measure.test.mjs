import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { measure, fixture } from "./measure.mjs";

const target="1".repeat(64),peer="2".repeat(64),model="tiny@sha#q4";
const catalog={id:model,kind:"model",providers:[
  {provider_id:target,available:true,workload_class:"causal_generation"}
]};
const token='data: {"choices":[{"delta":{"content":"測"}}]}\r\n\r\n';
const done="data: [DONE]\r\n\r\n";

function stages(turn) {
  const root={topology_id:"T",run_id:"R",model_id:model};
  const slices=[target,peer].map((node_id,i)=>({
    node_id, stage_id:"s"+i,stage_index:i,layer_start:i*4,layer_end:i*4+4
  }));
  return {
    topologies:[{...root,stages:slices}],
    statuses:slices.map(s=>({...root,...s,state:"ready",compute_operations:turn+4,
      selected_device:{backend_device:"fixture-only",stable_id:"do-not-print"}}))
  };
}

async function start(t,{send=(res)=>res.end(token+done),meter=stages,
  offer=catalog,provider=target,code=200}={}) {
  const requests=[];
  let n=0;
  const server=createServer(async(req,res)=>{
    const parts=[];
    for await(const chunk of req)parts.push(chunk);
    requests.push({path:req.url,method:req.method,
      target:req.headers["x-mesh-target"],body:Buffer.concat(parts).toString()});
    res.setHeader("content-type","application/json");
    if(req.url==="/api/runtime/stages")return res.end(JSON.stringify(meter(n++)));
    if(req.url.startsWith("/mesh/v1/models/lookup"))return res.end(JSON.stringify(offer));
    if(req.url!=="/v1/chat/completions"){res.writeHead(400);return res.end()}
    res.writeHead(code,{"content-type":"text/event-stream; charset=utf-8",
      "x-mesh-served-by":provider,location:"/should-not-follow"});
    send(res);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>{server.close();server.closeAllConnections()});
  const {port}=server.address();
  return {options:{model,target,port,consolePort:port},requests};
}

test("CLI does nothing without opt-in, never prints input values or inference text",async()=>{
  const path=fileURLToPath(new URL("./measure.mjs",import.meta.url));
  const help=execFileSync(process.execPath,[path],{encoding:"utf8"});
  assert.match(help,/--fixture/);
  const report=await fixture();
  assert.equal(report.textEvents,2);
  assert.equal(report.completionTokens,null);
  assert.equal(report.stageWindow.endpointCount,2);
  assert.equal(report.stageWindow.multiEndpointActivityInWindow,"all_stage_counters_advanced");
  assert.doesNotMatch(JSON.stringify(report),/Hello|fixture\/model|[a-f0-9]{64}/);
});

test("one targeted SSE stream, CRLF, split UTF-8, no role-only or whitespace TTFT",async t=>{
  const {options,requests}=await start(t,{
    send(res) {
      res.write(': ping\n\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":" "}}]}\n\n');
      const buf=Buffer.from(token), cut=buf.indexOf("測")+1;
      setTimeout(()=>res.write(buf.subarray(0,cut)),25);
      setTimeout(()=>res.end(Buffer.concat([
        buf.subarray(cut),Buffer.from('data: {"usage":{"completion_tokens":8}}\r\n\r\n'+done)
      ])),45);
    }
  });
  const r=await measure(options);
  assert.equal(r.textEvents,1);
  assert.equal(r.completionTokens,8);
  assert.ok(r.ttftMs>=35 && r.totalMs>=r.ttftMs);
  assert.equal(r.providerHeaderMatched,true);
  assert.equal(r.stageWindow.stagesWithSelectedDevice,2);
  assert.equal(r.stageWindow.stagesWithCounterIncrease,2);
  assert.equal(r.physicalHostCount,"unknown");
  assert.equal(r.gpuExecution,"unknown");
  assert.equal(r.perRequestSplit,"unknown");
  assert.doesNotMatch(JSON.stringify(r),/do-not-print|fixture-only|測|[0-9]{64}/);
  assert.deepEqual(requests.map(x=>x.path),["/mesh/v1/models/lookup?id=tiny%40sha%23q4",
    "/api/runtime/stages","/v1/chat/completions","/api/runtime/stages"]);
  assert.equal(requests[2].target,target);
  assert.equal(JSON.parse(requests[2].body).stream,true);
});

for(const [name,change] of [
  ["readiness only",s=>{delete s.statuses;s.active_topology_count=2}],
  ["ambiguous topology",s=>s.topologies.push(s.topologies[0])],
  ["stale run",s=>s.statuses[1].run_id="old"],
  ["a failed stage",s=>s.statuses[1].state="failed"],
  ["layer gap",s=>s.statuses[1].layer_start=s.topologies[0].stages[1].layer_start=5],
  ["counter reset",s=>s.statuses[0].compute_operations=0],
  ["only one active stage",s=>s.statuses[1].compute_operations=4],
  ["wrong provider",s=>s.topologies[0].stages[0].node_id=peer]
])test(name+" cannot prove multi-endpoint activity",async t=>{
  const {options}=await start(t,{meter:turn=>{
    const state=stages(turn);
    if(turn)change(state);
    return state;
  }});
  const result=await measure(options);
  assert.equal(result.stageWindow.multiEndpointActivityInWindow,"unknown");
});

test("no console is explicit, not a claim of single-node inference",async t=>{
  const {options,requests}=await start(t);
  const result=await measure({...options,consolePort:undefined});
  assert.equal(result.stageWindow.observation,"disabled");
  assert.equal(result.stageWindow.endpointCount,null);
  assert.equal(requests.length,2);
});

test("gated discovery never sends a prompt",async t=>{
  const {options,requests}=await start(t,{offer:{...catalog,
    providers:[{...catalog.providers[0],requires:["gate"]}]}});
  await assert.rejects(measure(options),/GATED/);
  assert.equal(requests.length,1);
});

for(const [scenario,reason] of [
  [{provider:peer},/PROVIDER_MISMATCH/],
  [{code:302},/HTTP_302/],
  [{code:409},/HTTP_409/],
  [{send:r=>r.end(done)},/EMPTY_STREAM/],
  [{send:r=>r.end(token)},/INCOMPLETE_STREAM/],
  [{send:r=>r.end(token+'data: {"error":{"message":"broken"}}\n\n'+done)},/STREAM_ERROR/],
  [{send:r=>r.end("event: error\ndata: {}\n\n"+done)},/STREAM_ERROR.*$/s]
])test("fail closed without retry or redirect "+reason,async t=>{
  const {options,requests}=await start(t,scenario);
  await assert.rejects(measure(options),reason);
  assert.equal(requests.length,3);
  assert.equal(requests.filter(x=>x.method==="POST").length,1);
});

test("timeout interrupts a stalled stream after the first event",async t=>{
  const {options,requests}=await start(t,{send:r=>r.write(token)});
  await assert.rejects(measure({...options,timeoutMs:350}),
    e=>["AbortError","TimeoutError"].includes(e.name));
  assert.equal(requests.filter(x=>x.method==="POST").length,1);
});
