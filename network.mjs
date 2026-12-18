import {devices,positions,configuration,setup,scenarios,newEdge} from "./topology.mjs";
import {simulate} from "./net-sim.mjs";
import {mountControls} from "./net-controls.mjs";
import {campus,campusPositions} from "./campus.mjs";
import {mountCatalog} from "./net-catalog.mjs";
import {mountStats} from "./net-stats.mjs";
import {icon,moveMarker,atTime} from "./mesh-map.mjs";
import {mountRacePlayer} from "./race-player.mjs";
import {mountModePlayer} from "./mode-player.mjs";
import {describePoint,mountMapInfo} from "./map-info.mjs";

const $=id=>document.getElementById(id);
const add=(parent,tag,text="",className="")=>{
  const el=document.createElement(tag);el.className=className;el.textContent=text;parent.append(el);return el;
};
const opt=(el,value,name)=>el.add(new Option(name,value));
const svg=(tag,attrs,parent=$("map"))=>{
  const n=document.createElementNS("http://www.w3.org/2000/svg",tag);
  for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));
  parent.append(n);return n;
};
const nice=x=>x==null?"—":Number(x.toFixed(1)).toLocaleString("en-US");
const time=x=>nice(x)+" ms";
const kind={short:"短",medium:"中",long:"長"};
const explain=b=>({DRAIN:"預留交班時間",FOREGROUND:"前景使用中",NO_PATH:"無可用路徑"})[b]??b;
const label=id=>id.length===1?"運算節點 "+id:devices[id[0]]+" "+id;
let ids,large=location.hash==="#campus",zoom=1,markers=[],whole=false,span=0;
const stats=mountStats($("net-stats"));
const catalog=mountCatalog($("catalog"),gib=>{
  state.requirements.gib=gib;$("task-gib").value=gib;change();
});
const reduced=matchMedia("(prefers-reduced-motion: reduce)");
const narrow=matchMedia("(max-width:670px)");
let state,cfg,report,scenario,part,index,refresh,paths,phases,dot,worker;
let playing=false,frame,progress=0,then=0;
let racing=false,comparing=false;
const info=mountMapInfo(id=>describePoint(state,cfg,racing?{race:race.context()}:
  comparing?{mode:modes.context()}:{job:report.jobs[index]},id));
const race=mountRacePlayer(info.update);
const modes=mountModePlayer({redraw:drawModes,showInputs:()=>side(false),reduced});
function drawModes(){
  if(!$("tuning").hidden)refresh?.();
  const r=modes.route();
  draw({routes:[],selected:r.selected},r);
}

function controls(){
  $("toggle").textContent=playing?"Ⅱ 暫停":"▶ 播放";
  $("back").disabled=index===0;
  $("next").disabled=index===state.count-1;
  $("whole").setAttribute("aria-pressed",String(whole));
  $("whole").textContent=whole?"切至單筆":"整批播放";
}
function stop(){playing=false;cancelAnimationFrame(frame);controls()}
function paint(){
  $("frame").firstElementChild.style.width=progress*100+"%";
  const p=Math.min(progress*phases.length,phases.length-0.000001);
  const s=phases[Math.floor(p)];
  const f=progress===1?1:p%1;
  const stamp=whole?progress*span:s.start+(s.end-s.start)*f;
  const ended=progress===1;
  $("clock").textContent=(whole?(ended?"整批完成":"整批播放"):ended?(worker?"已回覆":"未派工"):s.title)+" · T+"+time(stamp);
  stats.update(state,report,index,stamp);
  dot.setAttribute("visibility",!whole&&s.edge&&!ended?"visible":"hidden");
  if(!whole&&s.edge){
    moveMarker(dot,paths,{id:s.edge,from:s.from},f);
    dot.setAttribute("fill",s.reply?"#ffcf8c":"#fafffb");
  }
  if(whole){
    const working=new Set();
    report.jobs.forEach((j,k)=>{
      atTime(stamp,j,paths,markers[k]);
      const r=j.routes.find(c=>c.id===j.selected);
      if(r&&stamp>=r.startMs&&stamp<r.startMs+r.computeMs)working.add(r.id);
      $("jobs").children[k].classList.toggle("underway",!!r&&stamp>=j.atMs&&stamp<r.finishMs);
    });
    for(const el of $("vertices").children)el.classList.toggle("working",working.has(el.dataset.node));
  }else worker?.classList.toggle("working",!!s.run&&!ended);
}
function tick(now){
  if(!playing||!$("map")?.isConnected){stop();return}
  const dt=then?Math.min(100,now-then):0;
  then=now;
  const ms=whole?15000:Math.max(4200,phases.length*440);
  progress=Math.min(1,progress+dt*Number($("speed").value)/ms);
  paint();
  if(progress>=1){
    if(whole||index>=state.count-1){stop();return}
    selectJob(index+1);
  }
  frame=requestAnimationFrame(tick);
}
function play(){
  if(playing)return;
  if(progress===1)selectJob(whole?index:(index+1)%state.count);
  playing=true;then=0;controls();frame=requestAnimationFrame(tick);
}
function makePhases(job,r){
  if(!r)return [{start:job.atMs,end:job.atMs,title:"沒有合格節點"}];
  const hop=s=>({edge:s.id,from:s.from,start:s.departMs,end:s.arriveMs,reply:s.reply,
    title:(s.reply?"回傳 ":"送出 ")+s.from+" → "+s.to});
  const work=[];
  if(r.queueMs>0)work.push({title:"等待 "+r.id,start:job.atMs+r.uploadMs,end:r.startMs-r.coldMs});
  if(r.coldMs>0)work.push({title:r.id+" 暖機",start:r.startMs-r.coldMs,end:r.startMs});
  work.push({title:r.id+" 計算",start:r.startMs,end:r.startMs+r.computeMs,run:true});
  return [...job.segments.filter(s=>!s.reply).map(hop),...work,...job.segments.filter(s=>s.reply).map(hop)];
}
function coords(id){
  if(large){const [x,y]=campusPositions[id];return [x/940*100,y/650*100]}
  const [x,y]=positions[id];
  return narrow.matches?[y/480*100,x/940*100]:[x/940*100,y/480*100];
}
function draw(job,r){
  info.hide();
  const box=$("map");box.replaceChildren();$("vertices").replaceChildren();
  // A responsive grid can be zero-width for one resize notification.
  // ResizeObserver repeats the draw when the column expands again.
  const w=Math.max(1,box.clientWidth),h=Math.max(1,box.clientHeight);
  const pixel=id=>{const [x,y]=coords(id);return [w*x/100,h*y/100]};
  $("canvas").classList.toggle("compact",large&&(w<695||h<450));
  paths=new Map();
  const groups=new Map();
  for(const edge of cfg.edges){
    const k=[edge.from,edge.to].sort().join("/");
    if(!groups.has(k))groups.set(k,[]);
    groups.get(k).push(edge);
  }
  for(const e of cfg.edges){
    const off=!e.enabled||e.loss===100,hot=state.edges.find(l=>l.id===e.id).busy>=80;
    const styles=["link-group",e.kind,off?"wire-off":"",hot?"cross":"",r?.edgeIds.includes(e.id)?"line-used":"",!$("tuning").hidden&&part===e.id?"selected":""];
    const g=svg("g",{"class":styles.join(" "),"data-edge":e.id,tabindex:0,role:"button",
      "aria-label":e.id+" · "+e.from+" ↔ "+e.to+" · "+(off?"停用":nice(e.mbps)+" Mbps")});
    const [x,y]=pixel(e.from),[u,v]=pixel(e.to);
    const group=groups.get([e.from,e.to].sort().join("/"));
    const shift=(group.indexOf(e)-(group.length-1)/2)*46*(e.from<e.to?1:-1)
      +(e.kind==="wifi"?-22:e.kind==="wan"?15:6);
    const d=Math.hypot(x-u,y-v);
    const mx=(x+u)/2+shift*(y-v)/d,my=(y+v)/2+shift*(u-x)/d;
    const line="M"+x+","+y+" Q"+mx+","+my+" "+u+","+v;
    svg("path",{d:line,class:"link-glow"},g);
    const path=svg("path",{d:line,class:"line-draw"},g);
    const hit=svg("path",{d:line,class:"line-hit"},g);
    if(off||hot){
      const t=svg("text",{x:(x+u+2*mx)/4,y:(y+v+2*my)/4-6,"text-anchor":"middle","font-size":12,fill:"#ffcc9c","pointer-events":"none"},g);
      t.textContent=off?"×":nice(e.mbps)+" Mbps";
    }
    if(!racing)hit.onclick=()=>inspect(e.id);
    paths.set(e.id,{line:path,length:path.getTotalLength(),from:e.from});
  }
  dot=svg("circle",{r:5,fill:"#fafffb",visibility:"hidden","pointer-events":"none"});
  markers=whole?report.jobs.map(()=>svg("circle",{r:4,visibility:"hidden","pointer-events":"none"})):[];
  worker=null;
  for(const id of ids){
    const [x,y]=coords(id),isHost=id.length===1;
    const route=job.routes.find(c=>c.id===id);
    const host=state.nodes.find(n=>n.id===id);
    const dim=route?.blocker||state.disabled.has(id)||host?.online===false;
    const el=add($("vertices"),"button","",[isHost?"node":"infra",dim?"muted-node":"",r?.path.includes(id)?"used":"",!$("tuning").hidden&&part===id?"active":"",id===job.selected?"chosen":""].join(" "));
    el.style.left=x+"%";el.style.top=y+"%";el.dataset.node=id;
    el.innerHTML=icon(id);
    const attr=isHost?(!host.online?"離線":(id==="A"?"起點 · ":"")+
      (comparing?Math.min(host.gib,modes.context().options.vram):host.gib)+" GiB"):dim?"離線":({P:"AP",R:"路由",S:"交換"})[id[0]];
    const info=add(el,"span");add(info,"strong",id);add(info,"small",attr);
    el.setAttribute("aria-label",label(id)+" · "+(explain(route?.blocker)??attr));
    if(comparing&&r.hosts.includes(id))el.classList.add("chosen");
    if(!racing)el.onclick=()=>inspect(id);
    if(id===job.selected)worker=el;
  }
  if(racing){race.attach(paths);return}
  if(comparing){modes.attach(paths,dot);return}
  phases=makePhases(job,r);
  paint();
}
function comparison(job,r){
  const host=$("routes");host.replaceChildren();
  const fields=["主機","上傳路線","網路","排隊","暖機","計算","回覆耗時"];
  const head=add(host,"div","","net-row heading");
  for(const f of fields)add(head,"span",f);
  const sorted=[...job.routes].sort((a,b)=>Number(!!a.blocker)-Number(!!b.blocker)||(a.finishMs??Infinity)-(b.finishMs??Infinity));
  for(const c of sorted){
    const row=add(host,"div","","net-row "+(c.blocker?"blocked":c===r?"pick":""));
    const cells=[c.id+(c===r?" ✓":""),c.path.length===1?"本機":c.path.join(" → ")||"—",
      c.finishMs==null?"—":nice(c.networkMs),c.finishMs==null?"—":nice(c.queueMs),nice(c.coldMs),nice(c.computeMs),c.blocker?explain(c.blocker):time(c.finishMs-job.atMs)];
    cells.forEach((text,i)=>{const el=add(row,"span",text);if(i>=2&&i<=5)el.dataset.name=fields[i]});
  }
  $("rank-title").textContent="第 "+(index+1)+" 筆 · "+state.nodes.length+" 台候選主機";
  const hops=$("hops");hops.replaceChildren();
  if(!job.segments.length)hops.textContent=r?"本機處理，無需網路。":"所有候選都被排除。";
  for(const s of job.segments){
    const row=add(hops,"div","","row");
    const b=add(row,"button",s.id+"　"+s.from+" → "+s.to);b.onclick=()=>edit(s.id);
    add(row,"span",(s.reply?"回傳":"上傳")+" "+time(s.arriveMs-s.departMs)+"　排隊 "+time(s.queueMs)+"　重送 "+s.retries+" 包");
  }
  if(!r){$("explain").textContent="沒有節點符合全部條件，這筆工作不派出。下表列出各台的第一個阻擋原因。";return}
  const next=sorted.find(c=>c!==r&&!c.blocker);
  const delta=next?next.finishMs-r.finishMs:null;
  const why=next?delta<.05?"與 "+next.id+" 幾乎同時完成。":"比次快的 "+next.id+" 早 "+time(delta)+"。":"只有這台符合條件。";
  const longest=job.segments.slice().sort((a,b)=>(b.arriveMs-b.departMs)-(a.arriveMs-a.departMs))[0];
  const slow=longest?"最慢一段是 "+longest.from+" → "+longest.to+"，花 "+time(longest.arriveMs-longest.departMs)+"。":"";
  const local=job.routes.find(c=>c.id===state.origin);
  const gate=local.blocker?"本地 "+state.origin+" "+explain(local.blocker)+"。":"";
  $("explain").textContent=gate+"選 "+r.id+"，預估 "+time(r.finishMs-job.atMs)+" 收到回覆。"+why+
    "網路 "+time(r.networkMs)+"（含排隊 "+time(r.linkQueueMs)+"，重送 "+r.retries+" 包），主機排隊 "+time(r.queueMs)+"，暖機與運算 "+time(r.coldMs+r.computeMs)+"。"+slow;
}
function selectJob(i){
  index=i;progress=0;
  const job=report.jobs[index],r=job.routes.find(n=>n.id===job.selected);
  $("route-title").textContent=(whole?"追蹤第 ":"第 ")+(i+1)+" / "+report.jobs.length+" 筆 · "+kind[job.kind]+"任務"+(r?" → "+r.id:" · 未派工");
  $("path").textContent=r?r.path.length===1?"A 本機運算":"上傳　"+r.path.join(" → ")+"　· 回傳走原路":"無可用路徑或主機";
  $("model-tag").textContent="顯存門檻　"+state.requirements.gib+" GiB";
  for(const [j,b] of [...$("jobs").children].entries()){
    b.setAttribute("aria-pressed",String(j===i));b.classList.remove("underway");
  }
  catalog.update(state,report,index);
  draw(job,r);comparison(job,r);controls();
}
function recalc(){
  cfg=configuration(state);report=simulate(cfg);
  span=Math.max(1,...report.jobs.map(j=>j.routes.find(c=>c.id===j.selected)?.finishMs??j.atMs));
  $("jobs").replaceChildren();
  report.jobs.forEach((j,i)=>{
    const b=add($("jobs"),"button",String(i+1).padStart(2,"0")+" · "+(j.selected??"×"));
    add(b,"span",kind[j.kind]+"任務");
    b.onclick=()=>{stop();whole=false;selectJob(i)};
  });
  selectJob(Math.min(index,state.count-1));
  if(refresh)refresh();
}
function change(){
  if(comparing){
    cfg=configuration(state);modes.recalc();return;
  }
  $("brief").textContent="自訂拓樸 · 設定已套用，這一批工作從頭重算。";
  for(const el of $("cases").children)el.setAttribute("aria-pressed","false");
  recalc();
}
function side(editor){
  if(editor&&comparing)refresh?.();
  $("catalog").hidden=editor||comparing;$("tuning").hidden=!editor;
  $("mode-side").hidden=editor;
  $("settings").setAttribute("aria-pressed",String(editor));$("models").setAttribute("aria-pressed",String(!editor));
  for(const el of $("vertices").children)el.classList.toggle("active",editor&&el.dataset.node===part);
  for(const el of $("map").querySelectorAll(".link-group"))el.classList.toggle("selected",editor&&el.dataset.edge===part);
}
function inspect(id){
  if($("map-box").classList.contains("full-map"))expand(false);
  edit(id);
  const panel=$("settings").closest("aside");
  const top=panel.getBoundingClientRect().top;
  if(top<0||top>innerHeight-320)panel.scrollIntoView({block:"start"});
}
function edit(id){
  part=id;$("parts").value=id;
  side(true);
  const node=state.nodes.find(n=>n.id===id),edge=state.edges.find(e=>e.id===id);
  $("remove").disabled=!edge;
  $("wire-msg").textContent="";
  const root=$("editor");
  refresh=null;
  if(node||edge){
    refresh=mountControls(root,{node,edge,requirements:state.requirements,onChange:change,
      vramCap:comparing?()=>modes.context().options?.vram??80:null});
  }else{
    root.replaceChildren();
    const l=add(root,"label"),b=add(l,"input");b.type="checkbox";b.checked=!state.disabled.has(id);b.id="infra-online";
    l.append(label(id)+" 上線");
    add(root,"p","停用會同時切斷所有相連線路。","muted");
    b.onchange=()=>{if(b.checked)state.disabled.delete(id);else state.disabled.add(id);change()};
    for(const e of state.edges.filter(e=>e.from===id||e.to===id)){
      const btn=add(root,"button",e.id+" · "+e.from+" ↔ "+e.to);btn.onclick=()=>edit(e.id);
    }
  }
}
function parts(){
  const list=$("parts");list.replaceChildren();
  for(const id of ids)opt(list,id,label(id));
  for(const e of state.edges)opt(list,e.id,e.id+"　"+e.from+" ↔ "+e.to);
}
function taskInputs(){
  const form=$("inputs");form.replaceChildren();
  const select=add(add(form,"label","工作種類"),"select");
  select.id="work";
  for(const [key,v] of Object.entries({mixed:"混合",...kind}))opt(select,key,v);
  select.value=state.work;
  select.onchange=()=>{state.work=select.value;change()};
  for(const [field,text,min,max,step] of [
    ["count","請求數",1,24,1],["interval","到達間隔 ms",0,5000,1],["mb","送出 MB",0,200,0.01],
    ["replyMb","回傳 MB",0,100,0.01],["seed","亂數種子",0,99999,1],["gib","顯存 GiB",0,128,1],
    ["wh","電量 Wh",0,100,0.01],["writeMiB","寫入 MiB",0,100000,1],["utcHour","起始 UTC 小時",0,23,1]
  ]){
    const target=Object.hasOwn(state.requirements,field)?state.requirements:state;
    const el=add(add(form,"label",text),"input");
    Object.assign(el,{type:"number",id:"task-"+field,min,max,step,required:true,value:target[field]});
    el.oninput=()=>{if(el.validity.valid){target[field]=el.valueAsNumber;change()}};
    el.onblur=()=>{el.value=target[field]};
  }
}
function routeHash(hash){
  if(location.hash===hash)return;
  const url=new URL(location.href);
  url.hash=hash;
  try{history.replaceState(null,"",url)}catch{location.hash=hash}
}
function leaveSpecial(){
  info.hide();
  if(racing)race.close();
  if(comparing)modes.close();
  comparing=racing=false;
  document.body.classList.remove("mode-view","race-mode");
  $("open-race").setAttribute("aria-pressed","false");
  $("open-modes").setAttribute("aria-pressed","false");
  $("models").textContent="模型目錄";
  $("map-title").textContent="網路拓樸";
  $("back").textContent="上一筆";$("next").textContent="下一筆";
}
function openModes(fresh=false){
  if(state&&!racing&&!comparing)stop();
  const keep=!fresh&&!racing&&state?.nodes.length===17;
  leaveSpecial();comparing=true;large=true;whole=false;index=0;
  state=keep?{...state,requirements:{...state.requirements,gib:8}}:campus();
  ids=Object.keys(campusPositions);cfg=configuration(state);
  document.body.classList.add("mode-view");
  $("open-modes").setAttribute("aria-pressed","true");
  for(const id of ["campus","small"])$(id).setAttribute("aria-pressed","false");
  $("models").textContent="執行比較";
  $("back").textContent="上一步";$("next").textContent="下一步";
  routeHash("#modes");
  for(const key of ["from","to"]){
    $(key).replaceChildren();for(const id of ids)opt($(key),id,label(id));
  }
  $("to").value="P1";parts();edit("A");side(false);size(1);
  modes.open(state);
}
function openRace(){
  if(state&&!comparing&&!racing)stop();
  leaveSpecial();
  racing=true;large=true;whole=false;part=null;
  state=campus();ids=Object.keys(campusPositions);cfg=configuration(state);
  document.body.classList.add("race-mode");
  $("small").setAttribute("aria-pressed","false");
  $("campus").setAttribute("aria-pressed","false");
  $("open-race").setAttribute("aria-pressed","true");
  routeHash("#race");
  race.open(cfg,reduced.matches);size(1);
  draw({routes:[],selected:"F"});
  if(!reduced.matches)race.play();
}
function reset(key){
  leaveSpecial();
  routeHash(large?"#campus":"");
  scenario=key;state=large?campus():setup(key);index=0;whole=false;
  ids=Object.keys(large?campusPositions:positions);
  const [,,c,d,e,f,g]=state.nodes;
  const trunk=large?"L30":"L8";
  if(large){
    if(key==="traffic")state.edges[29].busy=99;
    if(key==="cut")state.disabled.add("R2");
    if(key==="return")f.untilMs=400;
    if(key==="wireless"){
      for(const link of state.edges)if(link.kind==="wifi")Object.assign(link,{busy:60,jitter:18,loss:5});
      Object.assign(c,{plugged:true,factor:0.12,gib:32});
      state.requirements.gib=32;f.online=false;g.online=false;
    }
    if(key==="budget"){
      state.requirements.gib=24;e.writeMiB=0;f.trusted=false;g.wh=0;d.untilMs=100;
    }
  }
  $("campus").setAttribute("aria-pressed",String(large));$("small").setAttribute("aria-pressed",String(!large));
  for(const field of ["from","to"]){
    $(field).replaceChildren();for(const id of ids)opt($(field),id,id);
  }
  $("to").value="P1";
  size(1);
  stop();refresh=null;
  const campusText={normal:"四個區域，17 台主機。從 A 發出請求，觀察 E、F 與其他區域的選擇。",traffic:"R1 → R2 的主線負載達 99%，觀察 R5 的備援路徑。",wireless:"C 的 Wi-Fi 有 5% 丟包，工作需要 32 GiB。觀察重送和其他主機的競爭。",cut:"R2 離線，右上區域與其他區域失去連線。",return:"F 將在 400 ms 回到前景，觀察後續請求改派。",budget:"工作需要 24 GiB，顯存之外還有信任、前景、電量與 SSD 額度限制。"};
  $("brief").textContent=large?campusText[key]:scenarios[key][1];
  for(const b of $("cases").children)b.setAttribute("aria-pressed",String(b.dataset.key===key));
  parts();taskInputs();recalc();edit(({wireless:large?"L3":"L4",return:large?"F":"E",cut:"R2",budget:"E"})[key]??trunk);
  side(key!=="normal");
  if(!reduced.matches)play();
}
for(const [key,[name]] of Object.entries(scenarios)){
  const b=add($("cases"),"button",name);b.dataset.key=key;b.onclick=()=>reset(key);
}
$("open-race").onclick=openRace;
$("open-modes").onclick=()=>openModes();
const special=()=>racing?race:comparing?modes:null;
$("toggle").onclick=()=>special()?special().toggle():playing?stop():play();
$("restart").onclick=()=>{if(special())return special().restart();stop();selectJob(0);play()};
$("back").onclick=()=>{if(special())return special().skip(-1);stop();whole=false;selectJob(index-1)};
$("next").onclick=()=>{if(special())return special().skip(1);stop();whole=false;selectJob(index+1)};
$("whole").onclick=()=>{stop();whole=!whole;selectJob(index);play()};
$("models").onclick=()=>side(false);
$("settings").onclick=()=>side(true);
$("small").onclick=()=>{large=false;reset("normal")};
$("campus").onclick=()=>{large=true;reset("normal")};
$("reset").onclick=()=>racing?openRace():comparing?openModes(true):reset(scenario);
$("parts").onchange=()=>edit($("parts").value);
function size(z){
  const viewport=$("viewport"),base=viewport.clientWidth;
  const full=$("map-box").classList.contains("full-map");
  const limit=window.innerHeight-(full?192:402);
  const desired=large?base*.65:base*.5;
  const height=Math.round(narrow.matches
    ?large?Math.min(525,Math.max(390,base*1.14)):Math.min(615,base*1.57)
    :Math.max(large?405:348,Math.min(full?limit:Math.min(desired,limit),full?1040:740)));
  const center=(start,width,total)=>(start+width/2)/(total||1);
  const cx=center(viewport.scrollLeft,base,viewport.scrollWidth);
  const cy=center(viewport.scrollTop,viewport.clientHeight,viewport.scrollHeight);
  zoom=Math.max(1,Math.min(3,z));
  viewport.style.height=height+"px";
  $("canvas").style.width=zoom*100+"%";
  $("canvas").style.height=height*zoom+"px";
  viewport.scrollLeft=Math.round(cx*viewport.scrollWidth-base/2);
  viewport.scrollTop=Math.round(cy*viewport.scrollHeight-viewport.clientHeight/2);
  $("less").disabled=zoom<=1;$("more").disabled=zoom>=3;$("original").textContent=Math.round(zoom*100)+"%";
}
$("more").onclick=()=>size(zoom+.5);
$("less").onclick=()=>size(zoom-.5);
$("original").onclick=()=>size(1);
function expand(show){
  $("map-box").classList.toggle("full-map",show);document.body.classList.toggle("expanded",show);
  $("expand").setAttribute("aria-pressed",String(show));
  $("expand").textContent=show?"縮回檢視":"⛶ 放大檢視";size(zoom);
}
$("expand").onclick=()=>expand(!$("map-box").classList.contains("full-map"));
document.addEventListener("keydown",e=>{if(e.key==="Escape")expand(false)});
$("add").onclick=()=>{
  const a=$("from").value,b=$("to").value;
  if(a===b||state.edges.length>=48){$("wire-msg").textContent="請選兩個不同端點，最多 48 條線路。";return}
  const edge=newEdge("L"+state.next++,a,b,$("medium").value);
  state.edges.push(edge);parts();edit(edge.id);change();
};
$("remove").onclick=()=>{
  if(!state.edges.some(e=>e.id===part))return;
  state.edges=state.edges.filter(e=>e.id!==part);parts();edit("A");change();
};
$("save-net").onclick=()=>{
  const file=new Blob([JSON.stringify({schema:"compute-lab.network.v1",synthetic:true,
    inputs:{...state,disabled:[...state.disabled]},config:cfg,report},null,2)],{type:"application/json"});
  const link=document.createElement("a");link.href=URL.createObjectURL(file);link.download="network-simulation.json";link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
};
function loadView(){
  if(location.hash==="#modes"){openModes();return}
  if(location.hash==="#race"){openRace();return}
  large=location.hash==="#campus";
  reset("normal");
  if(large){
    stop();whole=true;selectJob(0);
    if(!reduced.matches)play();
  }
}
loadView();
window.addEventListener("hashchange",loadView);
window.addEventListener("resize",()=>size(zoom));
new ResizeObserver(()=>{
  if(racing){draw({routes:[],selected:"F"});return}
  if(comparing){drawModes();return}
  const job=report.jobs[index];draw(job,job.routes.find(r=>r.id===job.selected));
}).observe($("canvas"));
