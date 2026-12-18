import {runRace} from "./gpu-race.mjs";
import {mountRacePanel} from "./race-panel.mjs";
import {simulate} from "./net-sim.mjs";
import {moveMarker} from "./mesh-map.mjs";

// Routing is computed from the campus graph. Fix arrival times separately
// so the four runs can be compared at the very same instant.
export function raceRoutes(config) {
  return ["A","M"].map(origin=>{
    const task={...config.tasks[0],mb:0.001,replyMb:0};
    const {jobs}=simulate({...config,origin,tasks:[task]});
    const route=jobs[0].routes.find(r=>r.id==="F");
    if(!route?.path.length)throw Error("Missing campus path from "+origin);
    return {origin,path:route.path,edgeIds:route.edgeIds};
  });
}

const $=id=>document.getElementById(id);
const names={none:"無預約",reserve:"原子預約",lease:"預約 + Lease",fence:"Lease + Fencing"};
const colors={A:"#69b3ff",M:"#ffb578"};
const stepDuration=2350;

export function mountRacePlayer(onFrame=()=>{}){
  let report,mode,index,time,frame=0,prev=0,routes,paths,markers;
  const current=()=>report.runs.find(r=>r.mode===mode);
  const last=()=>current().events.length-1;
  const panel=mountRacePanel($("race-side"),$("race-detail"),{
    onMode:next=>{mode=next;seek(index)},
    onStep:seek,
    onCapacity:capacity=>change({capacity}),
    onDelay:delayMs=>change({delayMs})
  });
  const cells=["F 可借","每筆需求","派工承諾","有效預約","核准啟動","當前超額"].map(label=>{
    const div=document.createElement("div");
    div.innerHTML="<span>"+label+"</span><strong></strong><small> GiB</small>";
    $("race-stats").append(div);
    return div.querySelector("strong");
  });
  function render(){
    const event=current().events[index];
    const {capacity,demand}=report;
    const {promisedGiB,heldGiB,acceptedGiB,actor,atMs,title}=event;
    const over=Math.max(0,promisedGiB-capacity,acceptedGiB-capacity);
    panel.update(report,mode,index);
    [capacity,demand,promisedGiB,heldGiB,acceptedGiB,over].forEach((n,i)=>{
      cells[i].textContent=n;
      cells[i].classList.toggle("alarm",i===5?n>0:n>capacity);
    });
    $("map-title").textContent="GPU 爭用";
    $("route-title").textContent=names[mode]+"　·　"+(index+1)+" / "+(last()+1);
    $("clock").textContent="事件時間　T+"+atMs+" ms";
    $("path").textContent=title;
    $("path").classList.toggle("alarm",over>0);
    $("model-tag").textContent="A、M → GPU F　·　每筆 "+demand+" GiB";
    $("back").disabled=index===0;
    $("next").disabled=index===last();
    $("race-end").disabled=index===last();
    $("frame").firstElementChild.style.width=index/last()*100+"%";
    for(const el of $("vertices").children){
      const id=el.dataset.node;
      if(id==="F"){
        el.querySelector("small").textContent="可借 "+capacity+" GiB";
        el.setAttribute("aria-label","GPU F · 本次開放 "+capacity+" GiB");
        el.classList.toggle("risk",over>0);
      }
      el.classList.toggle("speaking",actor===id||actor==="both"&&id in colors);
    }
    mark();onFrame();
  }
  function mark(){
    const now=current().events[index];
    routes.forEach((route,i)=>{
      const dot=markers[i];
      // Only animate actual reads, claims and deliveries. Waiting is local.
      const actor=route.origin;
      const sent=now.transfer&&(now.actor==="both"||now.actor===actor);
      const fraction=time/stepDuration;
      const visible=!!frame&&sent&&fraction<.78;
      dot.setAttribute("visibility",visible?"visible":"hidden");
      if(!visible)return;
      const position=(now.actor==="both"?1-fraction/.78:fraction/.78)*route.edgeIds.length;
      const j=Math.min(route.edgeIds.length-1,Math.floor(position));
      moveMarker(dot,paths,{id:route.edgeIds[j],from:route.path[j]},position-j);
    });
  }
  function attach(nextPaths){
    paths=nextPaths;
    markers=routes.map(({origin,edgeIds})=>{
      for(const id of edgeIds)paths.get(id).line.parentNode.classList.add("from-"+origin);
      const dot=document.createElementNS("http://www.w3.org/2000/svg","circle");
      dot.setAttribute("fill",colors[origin]);
      dot.setAttribute("r","4.5");
      dot.setAttribute("pointer-events","none");
      $("map").append(dot);
      return dot;
    });
    for(const el of $("vertices").children){
      const id=el.dataset.node;
      el.classList.toggle("participant",routes.some(r=>r.path.includes(id)));
      if(id in colors){
        el.querySelector("small").textContent="排程器";
        el.setAttribute("aria-label","排程器 "+id);
      }
    }
    render();
  }
  function stop(){
    cancelAnimationFrame(frame);frame=0;prev=0;
    $("toggle").textContent="▶ 播放";
    for(const dot of markers??[])dot.setAttribute("visibility","hidden");
  }
  function seek(i){
    stop();index=Math.min(last(),Math.max(0,i));time=0;render();
  }
  function tick(t){
    time+=prev?Math.min(t-prev,120)*Number($("speed").value):0;
    prev=t;
    if(time>=stepDuration){
      time=0;index++;render();
      if(index===last()){stop();return}
    }else mark();
    frame=requestAnimationFrame(tick);
  }
  function play(){
    if(frame)return;
    if(index===last())seek(0);
    $("toggle").textContent="Ⅱ 暫停";
    frame=requestAnimationFrame(tick);
  }
  function change(patch){
    report=runRace({capacity:report.capacity,delayMs:report.delayMs,...patch});
    seek(index);
  }
  function save(){
    const value={schema:"compute-lab.gpu-race.v1",synthetic:true,mode,index,routes,report};
    const link=document.createElement("a");
    link.href=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:"application/json"}));
    link.download="gpu-race.json";link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  }
  $("save-race").onclick=save;
  $("race-end").onclick=()=>seek(last());
  return {
    open(config,reduced){
      stop();mode="lease";report=runRace();index=reduced?last():0;time=0;
      routes=raceRoutes(config);
      $("race-paths").textContent=routes.map(r=>r.path.join(" → ")).join("　／　");
      $("back").textContent="上一步";$("next").textContent="下一步";
    },
    close(){
      stop();$("map-title").textContent="網路拓樸";
      $("back").textContent="上一筆";$("next").textContent="下一筆";
      $("path").classList.remove("alarm");
    },
    context:()=>({event:current().events[index],name:names[mode],routes,capacity:report.capacity,demand:report.demand}),
    attach,play,toggle:()=>frame?stop():play(),restart:()=>{seek(0);play()},skip:n=>seek(index+n)
  };
}
