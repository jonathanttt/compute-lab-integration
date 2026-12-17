// Node.js 22. No listener or outbound traffic unless --fixture or --live is selected.
import { once } from "node:events";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { lookup, prepare } from "./vendor/mesh-llm-bridge/bridge.mjs";

const endpoint = /^[a-f0-9]{64}$/;
const loopback = port => "http://127.0.0.1:" + port;
const validPort = n => Number.isInteger(n) && n >= 1 && n <= 65535;
const ms = value => Math.round(value * 1000) / 1000;

async function open(url, type, signal, options = {}) {
  const response = await fetch(url, {
    ...options, signal, redirect: "manual", credentials: "omit"
  });
  const media = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (response.status !== 200 || media !== type || !response.body) {
    await response.body?.cancel();
    throw Error(response.status !== 200 ? "HTTP_" + response.status : "BAD_MEDIA_TYPE");
  }
  return response;
}

async function readJSON(url, signal) {
  const response = await open(url, "application/json", signal);
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw Error("RESPONSE_TOO_LARGE");
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

// Mesh-LLM v0.81.0, host-runtime/src/api/mod.rs:658-744. Only one exact match.
// A ready stage without an advancing counter is not execution evidence.
function snapshot(payload, model, target) {
  const matches = payload.topologies.filter(t => t.model_id === model &&
    t.stages.some(s => s.stage_index === 0 && s.node_id === target));
  if (matches.length !== 1) return null;
  const { topology_id, run_id, stages } = matches[0];
  if (!topology_id || !run_id || !stages.length || !Array.isArray(payload.statuses)) return null;
  const counters = [], layout = [], nodes = new Set(), ids = new Set();
  let edge = 0, devices = 0;
  for (const s of stages.toSorted((a,b) => a.stage_index - b.stage_index)) {
    if (s.stage_index !== layout.length || s.layer_start !== edge ||
        !Number.isSafeInteger(s.layer_end) || s.layer_end <= edge ||
        typeof s.node_id !== "string" || !endpoint.test(s.node_id) ||
        !s.stage_id || ids.has(s.stage_id)) return null;
    const rows = payload.statuses.filter(r => r.topology_id === topology_id &&
      r.run_id === run_id && r.stage_id === s.stage_id);
    const r = rows[0];
    if (rows.length !== 1 || r.model_id !== model || r.node_id !== s.node_id ||
        r.stage_index !== s.stage_index || r.layer_start !== edge ||
        r.layer_end !== s.layer_end || r.state !== "ready" || r.error) return null;
    ids.add(s.stage_id);
    nodes.add(s.node_id);
    edge = s.layer_end;
    layout.push([s.stage_id,s.node_id,edge]);
    counters.push(Number.isSafeInteger(r.compute_operations) && r.compute_operations >= 0
      ? r.compute_operations : null);
    if (r.selected_device?.backend_device) devices++;
  }
  return { key:JSON.stringify([topology_id,run_id,layout]), counters, devices, nodes:nodes.size };
}

async function observe(port, model, target) {
  if (!port) return null;
  try {
    const body = await readJSON(loopback(port) + "/api/runtime/stages", AbortSignal.timeout(6500));
    return snapshot(body,model,target);
  } catch {
    // A failed, inaccessible or incompatible console cannot establish a split.
    return null;
  }
}

function evidence(before, after, enabled) {
  const unknown = { readyStages: null, endpointCount:null, stagesWithSelectedDevice:null,
    stagesWithCounterIncrease:null, multiEndpointActivityInWindow:"unknown" };
  if (!enabled) return {...unknown, observation:"disabled"};
  if (!before || !after) return {...unknown, observation:"no_unique_ready_snapshot"};
  if (before.key !== after.key) return {...unknown, observation:"topology_changed"};
  const counts = after.counters.map((v,i) => v == null || before.counters[i] == null ||
    v < before.counters[i] ? null : v - before.counters[i]);
  const increased = counts.includes(null) ? null : counts.filter(d => d > 0).length;
  return { observation:"same_ready_topology", readyStages:counts.length, endpointCount:after.nodes,
    stagesWithSelectedDevice:after.devices, stagesWithCounterIncrease:increased,
    multiEndpointActivityInWindow:after.nodes >= 2 && increased === counts.length
      ? "all_stage_counters_advanced" : "unknown" };
}

// TTFT here means first visible content received by this client. SSE events can
// bundle many tokens. Ignore role-only, reasoning-only and whitespace chunks.
async function stream(port, request, signal) {
  const started = performance.now();
  const response = await open(loopback(port) + request.path,"text/event-stream",signal,{
    method:"POST", headers:{...request.headers,accept:"text/event-stream"},
    body:JSON.stringify({...request.body,stream:true})
  });
  if (response.headers.get("x-mesh-served-by")?.toLowerCase() !== request.headers["x-mesh-target"]) {
    await response.body.cancel();
    throw Error("PROVIDER_MISMATCH");
  }
  let first = null, textEvents = 0, buffer = "", completionTokens = null, size = 0;
  const decoder = new TextDecoder("utf8",{fatal:true});
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > 1024 * 1024) throw Error("STREAM_TOO_LARGE");
    buffer += decoder.decode(bytes,{stream:true});
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const record = buffer.slice(0,match.index).split(/\r?\n/);
      buffer = buffer.slice(match.index + match[0].length);
      if (record.some(line=>/^event:\s*error\s*$/.test(line))) throw Error("STREAM_ERROR");
      const data = record.filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n").trim();
      if (!data) continue;
      if (data === "[DONE]") {
        if (!textEvents) throw Error("EMPTY_STREAM");
        return {ttftMs:ms(first),totalMs:ms(performance.now()-started),textEvents,completionTokens};
      }
      const event = JSON.parse(data);
      const choice = event?.choices?.[0];
      if (event?.error || choice?.finish_reason === "error") throw Error("STREAM_ERROR");
      const value = choice?.delta?.content;
      if (typeof value === "string" && value.trim()) {
        first ??= performance.now() - started;
        textEvents++;
      }
      const tokens = event?.usage?.completion_tokens;
      if (Number.isSafeInteger(tokens) && tokens >= 0) completionTokens=tokens;
    }
  }
  throw Error("INCOMPLETE_STREAM");
}

// One lookup, at most one chat, no redirects, authorization flow or fallback.
export async function measure({port, model, target, consolePort, timeoutMs=120000}) {
  if (!validPort(port) || (consolePort !== undefined && !validPort(consolePort))) throw Error("INVALID_PORT");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw Error("INVALID_TIMEOUT");
  const path = lookup(model,target);
  const catalog = await readJSON(loopback(port)+path,AbortSignal.timeout(timeoutMs));
  const request = prepare(catalog,model,target);
  const id = request.headers["x-mesh-target"];
  const before = await observe(consolePort,model,id);
  const timing = await stream(port,request,AbortSignal.timeout(timeoutMs));
  const after = await observe(consolePort,model,id);
  return {providerHeaderMatched:true,...timing,
    stageWindow:evidence(before,after,consolePort!==undefined),
    perRequestSplit:"unknown",physicalHostCount:"unknown",gpuExecution:"unknown"};
}

// Entirely synthetic. Two invented node IDs behind a single HTTP process.
export async function fixture() {
  const model="fixture/model#demo", target="a".repeat(64);
  const provider={provider_id:target,available:true,workload_class:"causal_generation"};
  const stages=[target,"b".repeat(64)].map((node_id,i)=>({
    stage_id:"stage-"+i,stage_index:i,node_id,layer_start:i*12,layer_end:(i+1)*12
  }));
  const run = {topology_id:"demo",run_id:"test",model_id:model};
  let operations=5;
  const server = createServer(async (req,res)=>{
    res.setHeader("content-type","application/json");
    if (req.method==="GET" && req.url==="/api/runtime/stages") {
      return res.end(JSON.stringify({topologies:[{...run,stages}],
        statuses:stages.map(s=>({...run,...s,compute_operations:operations,state:"ready"}))}));
    }
    if (req.method==="GET" && req.url===lookup(model,target))
      return res.end(JSON.stringify({id:model,kind:"llm",providers:[provider]}));
    if(req.method!=="POST" || req.url!=="/v1/chat/completions" || req.headers["x-mesh-target"]!==target) {
      res.writeHead(404);return res.end("{}");
    }
    req.resume();
    operations++;
    res.writeHead(200,{"content-type":"text/event-stream","x-mesh-served-by":target});
    res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    setTimeout(()=>res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'),15);
    setTimeout(()=>res.end('data: {"choices":[{"delta":{"content":"!"}}]}\n\ndata: [DONE]\n\n'),30);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const {port}=server.address();
  try { return await measure({port,consolePort:port,model,target}); }
  finally {server.close();server.closeAllConnections();}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [flag,...extra]=process.argv.slice(2);
  try {
    if (extra.length || !["--live","--fixture"].includes(flag)) {
      console.log("node measure.mjs --fixture | --live (MESH_PORT, MESH_MODEL, MESH_TARGET; optional MESH_CONSOLE_PORT)");
      if (flag) process.exitCode=1;
    } else {
      const env=process.env;
      const local=flag==="--fixture";
      const result=local ? await fixture():await measure({port:Number(env.MESH_PORT),
        model:env.MESH_MODEL,target:env.MESH_TARGET,
        consolePort:env.MESH_CONSOLE_PORT===undefined?undefined:Number(env.MESH_CONSOLE_PORT)});
      console.log(JSON.stringify({mode:local?"synthetic_localhost_fixture":"live_loopback_api",...result},null,2));
    }
  } catch(error) {
    const code = /^[A-Z0-9_]+$/.test(error.message) ? error.message :
      ["TimeoutError","AbortError"].includes(error.name) ? "TIMEOUT" :
      error.name==="SyntaxError"?"INVALID_JSON":"TRANSPORT_ERROR";
    console.error(code);
    process.exitCode=1;
  }
}
