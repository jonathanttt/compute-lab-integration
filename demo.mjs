import {open,writeFile,mkdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {runLab,presets} from './lab.mjs';

async function load(file) {
  const handle=await open(file,'r');
  try {
    if(!(await handle.stat()).isFile())throw Error("INVALID_FILE");
    const bytes=Buffer.alloc(262145);
    let used=0;
    while(used<bytes.length){
      const {bytesRead}=await handle.read(bytes,used,bytes.length-used,null);
      if(!bytesRead) break;
      used+=bytesRead;
    }
    if(used>262144) throw Error("INPUT_TOO_LARGE");
    return JSON.parse(bytes.toString("utf8",0,used).replace(/^\uFEFF/,""));
  } finally {await handle.close()}
}
async function demo(args) {
  const parsed=new Map();
  while(args.length){
    const key=args.shift();
    const n=key==="--hosts"?2:1;
    if(!["--preset","--hosts","--probes","--out"].includes(key)||parsed.has(key))throw Error("INVALID_ARGUMENT");
    const v=args.splice(0,n);
    if(v.length!==n || v.some(x=>!x.trim()||x.startsWith('--')))throw Error("INVALID_ARGUMENT");
    parsed.set(key,v);
  }
  const [name='split']=parsed.get('--preset')??[];
  const [a,b]=parsed.get('--hosts')??[];
  const [probes]=parsed.get('--probes')??[];
  const [folder]=parsed.get('--out')??[];
  if(!Object.hasOwn(presets,name)) throw Error("Usage: node demo.mjs [--preset "+Object.keys(presets).join("|")+"] [--hosts near.json far.json] [--probes probes.json] [--out NEW_DIRECTORY]");
  if(a && (await realpath(a))===(await realpath(b)))throw Error("DUPLICATE_HOST_FILE");
  const input={};
  if(a){input.near=await load(a);input.far=await load(b)}
  if(probes)input.trace=await load(probes);
  const report=runLab(presets[name],input);
  const {routing:r,execution:e}=report;
  if(folder){
    await mkdir(folder);
    const save=(file,obj)=>writeFile(join(folder,file),typeof obj==="string"?obj:JSON.stringify(obj,null,2)+"\n",{flag:"wx"});
    await save('simulation.json',report);
    if(e.descriptor)await save('pinned.yml',e.descriptor);
    if(e.lock){await save('lock.json',e.lock);await save('mesh.toml',e.toml)}
  }
  console.log(JSON.stringify({simulation:true,prompt:e.prompt,inputs:report.inputs,path:r.activePath,history:r.replay.windows,
    desktop:r.guard.action,eligible:r.eligible,single:r.chosen,mode:e.mode,stages:e.stages,
    status:e.status,events:e.events,dispatched:e.dispatched,verified:e.verified,
    migration:e.migration?.action??e.migrationReason,response:e.response},null,2));
}
demo(process.argv.slice(2)).catch(e=>{console.error(e.code??(e instanceof SyntaxError?"INVALID_JSON":e.message));process.exitCode=1});
