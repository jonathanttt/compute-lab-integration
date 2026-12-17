// Start two private llama.cpp CPU workers just for this run. No installs or downloads.
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { runNative } from "./native.mjs";

async function port() {
  const temp = createServer();
  temp.listen(0, "127.0.0.1");
  await once(temp,"listening");
  const n = temp.address().port;
  await new Promise(resolve => temp.close(resolve));
  return n;
}
const owned = [];
function stop() {
  for (const p of owned) if (p.exitCode === null && !p.killed) p.kill();
}
for(const event of ["SIGINT","SIGTERM"]) process.once(event,()=>{stop();process.exit(1)});
process.on("exit",stop);

async function worker(bin,model,threads) {
  const n = await port();
  const p = spawn(bin,["--host","127.0.0.1","--port",String(n),"-m",model,"--device","none",
    "-ngl","0","-c","512","-np","1","-t",String(threads),"--no-webui"],
    {windowsHide:true,stdio:["ignore","ignore","pipe"],
    env:Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("LLAMA_ARG_")))});
  owned.push(p);
  let err;
  p.on("error", e=> {err=e.code});
  p.stderr.on("data", chunk=>{if(process.env.LAB_VERBOSE==="1")process.stderr.write(chunk)});
  const start=performance.now();
  while(performance.now()-start<60000){
    await wait(120);
    if(err || p.exitCode!==null)throw Error("CPU worker failed to start. Check the build, model and flags.");
    try{
      const res=await fetch("http://127.0.0.1:"+n+"/props",{signal:AbortSignal.timeout(1500),redirect:"error"});
      if(res.ok && (await res.json()).model_path===model && p.exitCode===null) return n;
    } catch { /* loading */ }
  }
  throw Error("Worker did not report the requested model before timeout");
}
try {
  if(process.argv.length!==4)throw Error("Usage: node cpu-lab.mjs <llama-server executable> <small local GGUF>");
  const bin=await realpath(process.argv[2]);
  const model=await realpath(process.argv[3]);
  const ports=[await worker(bin,model,1),await worker(bin,model,2)];
  const result=await runNative({ports});
  result.backend="cpu-requested";
  result.threads=[1,2];
  console.log(JSON.stringify(result,null,2));
} catch(e){
  console.error(e.code || e.message);
  process.exitCode=1;
} finally {stop()}
