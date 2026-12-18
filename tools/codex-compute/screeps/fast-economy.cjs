'use strict'
// Isolated launcher for the 11989 economy harness. No installed package edits.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process')
const assert=require('node:assert/strict'), crypto=require('node:crypto')
const tag='__economy_snapshot_v1'
function project(o) {
 const {_id,type,room,x,y,user}=o
 switch(type){
 case 'creep': return {_id,type,room,x,y,user,name:o.name,spawning:o.spawning,store:{energy:o.store.energy},body:o.body.map(b=>({type:b.type}))}
 case 'controller':return {type,room,level:o.level,progress:o.progress,reservation:o.reservation}
 case 'source':return {type,room,x,y,_id,energy:o.energy}
 case 'spawn':case 'extension':return {type,room,x,y,user,store:{energy:o.store.energy}}
 case 'road':return {type,room,x,y,hits:o.hits}
 case 'constructionSite':return {type,room,x,y,user,structureType:o.structureType,progress:o.progress,progressTotal:o.progressTotal}
 case 'energy':return {type,room,x,y,energy:o.energy}
 default:return {type,room}
 }
}
function install(entry){
 require(path.resolve(path.dirname(entry),'../lib/index.js'))
 const db=require(path.resolve(path.dirname(entry),'../lib/db.js'))
 const original=db.dbRequest
 db.dbRequest=function(collection,method,args,done){
   const rooms=args?.[0]?.[tag]
   if(collection!=='rooms.objects'||method!=='find'||!Array.isArray(rooms))return original.apply(this,arguments)
   original(collection,'find',[{}],(err,objects)=>{
     if(err)return done(err)
     let rows
     try{rows=objects.map(project)}catch(e){return done(e.message)}
     db.dbEnvHmget('roomEventLog:',rooms,(error,events)=>done(error,{version:1,rows,events}))
   })
 }
}
async function snapshot(storage,rooms,check=false){
 const result=await storage.db['rooms.objects'].find({[tag]:rooms})
 assert.equal(result.version,1,'Missing snapshot handler')
 assert.equal(result.events.length,rooms.length)
 if(check){
   const full=await storage.db['rooms.objects'].find({})
   const logs=await Promise.all(rooms.map(r=>storage.env.hget(storage.env.keys.ROOM_EVENT_LOG,r)))
   assert.deepEqual(result.rows,JSON.parse(JSON.stringify(full.map(project))))
   assert.deepEqual(result.events,logs.map(v=>v??null))
 }
 return [result.rows,result.events]
}
module.exports={install,snapshot,project,tag}
async function main(){
 const [root,mode='check',id='11989-open',ticks='100',port='39171']=process.argv.slice(2)
 assert(root && ['check','fast','baseline','tcp'].includes(mode))
 assert(/^11989-(open|center|split|avoid|rush|dynamic)$/.test(id))
 assert(Number.isInteger(+ticks)&&+ticks>0&&+ticks<=70000)
 assert(Number.isInteger(+port)&&+port>1024&&+port<65536)
 const home=path.resolve(root),eco=path.join(home,'competition/lab/experiments/economy')
 const modules=path.join(home,'repo/experiments/node_modules')
 const source=path.join(eco,'runs',id,'bench.cjs')
 let s=fs.readFileSync(source,'utf8')
 assert.equal(crypto.createHash('sha256').update(s).digest('hex'),'83a7ce3d9ee3bd76da767302c4ebc18a288560b481b7be0e210cf34763117abe','Harness changed. Check all fields before updating.')
 const dir=fs.mkdtempSync(path.resolve('eco-'+mode+'-'))
 const target=path.join(dir,'case')
 fs.mkdirSync(target)
 const q=JSON.stringify
 function replace(old,value){assert.equal(s.split(old).length,2);s=s.replace(old,()=>value)}
 s=s.replaceAll("require('../../plan.cjs')","require("+q(path.join(eco,'plan.cjs'))+")")
 if(mode!=='baseline'){
   if(mode!=='tcp' && process.platform==='win32'){
     const pipe='\\\\.\\pipe\\eco-'+crypto.randomUUID()
     replace('port:+port,path:work','port:'+q(pipe)+',path:work')
   }
   const wrapper=path.join(dir,'storage.cjs')
   const entry=path.join(modules,'@screeps/storage/bin/start.js')
   fs.writeFileSync(wrapper,'require('+q(__filename)+').install('+q(entry)+');require('+q(entry)+')')
   replace('=>start(name,library,{',"=>start(name,name==='storage'?"+q(wrapper)+":library,{")
   replace("await Promise.all([server.common.storage.db['rooms.objects'].find({}),\n     Promise.all(active.map(j=>env.hget(env.keys.ROOM_EVENT_LOG,rooms[j])))])",
   "await require("+q(__filename)+").snapshot(server.common.storage,active.map(j=>rooms[j]),"+(mode==='check')+")")
 }
 replace('await server.start()', 'await server.start();const loopStart=performance.now()')
 replace('assert.equal(Number(await w.gameTime)',"console.log('LoopMs',performance.now()-loopStart);assert.equal(Number(await w.gameTime)")
 const file=path.join(target,'bench.cjs')
 fs.writeFileSync(file,s)
 console.log('Private results',target)
 const result=cp.spawnSync(process.execPath,['--no-node-snapshot',file,id,ticks,port],{stdio:'inherit',cwd:target,env:{...process.env,NODE_PATH:modules,STORAGE_HOST:'127.0.0.1'}})
 if(result.error)throw result.error
 process.exitCode=result.status??1
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
