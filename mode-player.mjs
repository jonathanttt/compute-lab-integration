import {planModes,scanModes,modePresets} from "./mode-engine.mjs";
import {mountModePanel} from "./mode-panel.mjs";
import {moveMarker} from "./mesh-map.mjs";

const $=id=>document.getElementById(id);
const labels={local:"本機推論",boost:"借遠端 GPU",rpc:"整筆遠端",split:"跨機分層"};
const lesson=[
  ["少量同步","額外 4 次",modePresets.default],
  ["頻繁同步","改為 32 次",modePresets.chat],
  ["服務塞車","RPC 等 200 ms",{...modePresets.chat,queue:200}],
  ["遠端忙碌","再等 500 ms",{...modePresets.chat,queue:200,remoteDelay:500}]
];

export function intervals(winners){
  const bands=[];
  for(const [i,id] of winners.entries()){
    const last=bands.at(-1);
    if(last&&last.id===id)last.end=i;
    else bands.push({start:i,end:i,id});
  }
  return bands;
}

// Each frame depicts an operation, not a clock sample. Use a representative
// round trip for the repeated CUDA synchronizations and token exchanges.
export function modeSteps(row,options){
  if(!row)return [{text:"沒有可用方案，請檢查下方限制"}];
  const [a,b]=row.hosts, [out,cut,reverse,reply]=row.legs;
  const steps=[{text:"A 收到同一筆推論需求 · 8 GiB",host:"A"}];
  if(out)steps.push({text:"A → "+a+(row.id==="boost"?" · 送出 GPU 工作":" · 送出完整輸入"),leg:out});
  if(row.parts.queue>0)steps.push({text:a+" 等候資源 · "+row.parts.queue+" ms",host:a});
  if(row.parts.cold>0)steps.push({text:"載入模型 · "+row.parts.cold+" ms",host:a});
  if(b){
    steps.push({text:a+" 計算前半層 · 4 GiB",host:a},
      {text:a+" → "+b+" · 傳中間結果",leg:cut,accent:true},
      {text:b+" 計算後半層 · 4 GiB",host:b},
      {text:b+" → "+a+" · 回傳 token ID，共 32 輪",leg:reverse,accent:true});
  }else{
    steps.push({text:a+(out?" 在遠端運算":" 本機運算，免傳輸"),host:a});
    if(row.id==="boost"&&options.sync)steps.push(
      {text:a+" → A · 等待同步結果",leg:cut,accent:true},
      {text:"A → "+a+" · 繼續運算，額外 "+options.sync+" 次往返",leg:out,accent:true});
  }
  if(out)steps.push({text:a+" → A · 傳回結果",leg:reply??cut,reply:true});
  steps.push({text:"A 收到結果 · 預估 "+Number(row.totalMs.toFixed(1)).toLocaleString("en-US")+" ms",host:"A"});
  return steps;
}

function boundaries(onInput,onLesson){
  const root=$("mode-boundaries");
  root.innerHTML='<div class="panel mx-lesson"><h3>同一筆推論，依序只改一項</h3><small>從 1 開始，依序點到 4。用預設園區可看到全部四種選擇。</small><div class="mx-trail"></div></div>'+
    '<div class="panel mx-scan"><h3>改到哪裡會換方式？</h3><small>固定其餘設定，逐點重算。點選區間可試最近的切換值。</small></div>';
  const steps=lesson.map(([title,detail,o],i)=>{
    const btn=document.createElement("button");btn.type="button";
    btn.innerHTML="<b>"+(i+1)+"　"+title+"</b><span>"+detail+"</span>";
    btn.onclick=()=>onLesson({...o});
    root.querySelector(".mx-trail").append(btn);
    return btn;
  });
  const axes=["sync","jitter"].map(key=>{
    const el=document.createElement("div");el.className="mx-axis";
    el.innerHTML='<div class="row"><b></b><span></span></div><div class="mx-rail"></div><div class="mx-picks"></div>';
    root.querySelector(".mx-scan").append(el);
    return {key,el};
  });
  $("go-lesson").onclick=()=>{
    $("mode-feedback").scrollIntoView({block:"start"});
    steps[0].focus({preventScroll:true});
  };
  return (ranges,o)=>{
    steps.forEach((b,i)=>b.setAttribute("aria-pressed",String(Object.keys(o).every(k=>o[k]===lesson[i][2][k]))));
    for(const {key,el} of axes){
      const bands=ranges[key],size=bands.at(-1).end+1,unit=key==="sync"?" 次":" ms";
      const active=el.querySelector(":focus")?.dataset?.start;
      const rail=el.querySelector(".mx-rail"),picks=el.querySelector(".mx-picks");
      rail.replaceChildren();picks.replaceChildren();
      el.querySelector("b").textContent=(key==="sync"?"額外同步 ":"額外 jitter ")+o[key]+unit;
      el.querySelector("span").textContent=bands.length===1?"範圍內不變":(bands.length-1)+" 個切換點";
      for(const {start,end,id} of bands){
        const here=start<=o[key]&&o[key]<=end;
        const text=(start===end?start:start+"–"+end)+unit+"　"+(labels[id]??"無解");
        const bar=document.createElement("i"),btn=document.createElement("button");
        bar.dataset.mode=btn.dataset.mode=id??"none";
        bar.title=text;bar.style.flex=String(end-start+1);rail.append(bar);
        btn.textContent=text;btn.dataset.start=start;
        btn.setAttribute("aria-pressed",String(here));
        const go=()=>onInput(key,o[key]<start?start:o[key]>end?end:start);
        btn.onclick=go;bar.onclick=go;picks.append(btn);
      }
      rail.style.setProperty("--mark",100*(o[key]+.5)/size+"%");
      if(active!=null)picks.querySelector('[data-start="'+active+'"]')?.focus({preventScroll:true});
    }
  };
}

export function mountModePlayer({redraw,showInputs,reduced}){
  let state,options,preset,report,previous,ranges,view,steps,paths,dot;
  let frame=0,last=0,pos=0,phase=0;
  const panel=mountModePanel({onInput:input,onPreset:choose,onInspect:preview});
  const renderRanges=boundaries(input,o=>{showInputs();apply(o)});
  const row=()=>report.modes.find(m=>m.id===view);
  function pause(){
    cancelAnimationFrame(frame);frame=last=0;
    $("toggle").textContent="▶ 播放";
  }
  function paint(){
    const current=steps[phase],leg=current.leg;
    $("clock").textContent=current.text;
    $("frame").firstElementChild.style.width=100*(phase+pos)/steps.length+"%";
    $("back").disabled=phase===0;$("next").disabled=phase===steps.length-1;
    $("model-tag").textContent="步驟 "+(phase+1)+" / "+steps.length+"　·　示意回放";
    for(const el of $("vertices").children)el.classList.toggle("working",el.dataset.node===current.host);
    dot.setAttribute("visibility",leg?"visible":"hidden");
    if(leg){
      const n=leg.edgeIds.length,t=n*pos,i=Math.min(n-1,Math.floor(t));
      dot.setAttribute("fill",current.accent?"#ffb36f":current.reply?"#5ce6bf":"#a1d4ff");
      moveMarker(dot,paths,{id:leg.edgeIds[i],from:leg.path[i]},t-i);
    }
  }
  function tick(now){
    const delay=steps[phase].leg?1600:1050;
    pos+=last?Math.min(100,now-last)*Number($("speed").value)/delay:0;
    last=now;
    if(pos>=1){
      if(phase===steps.length-1){pause();pos=1;paint();return}
      phase++;pos=0;
    }
    paint();frame=requestAnimationFrame(tick);
  }
  function play(){
    if(frame||!view)return;
    if(phase===steps.length-1){phase=0;pos=0}
    $("toggle").textContent="Ⅱ 暫停";
    frame=requestAnimationFrame(tick);
  }
  function preview(id){
    pause();view=id;
    const r=row();
    steps=modeSteps(r,options);phase=0;pos=view?0:1;
    $("toggle").disabled=$("restart").disabled=!r;
    $("map-title").textContent="17 台園區";
    $("route-title").textContent=r?((view===report.winner?"推薦":"預覽")+" · "+labels[view]+" · "+r.hosts.join(" → ")):"未派工";
    $("path").textContent=!r?"四種方式都不可用":!r.legs.length?"A 本機完成，沒有網路往返":
      r.legs.slice(0,r.legs.length/2).map((l,i)=>(i?l.path.slice(1):l.path).join(" → ")).join(" → ")+"　· 原路回傳";
    panel.render({options,preset,view,report,previous});
    redraw();
    if(!reduced.matches)play();
  }
  function apply(o,key=null){
    previous=report;options=o;preset=key;
    report=planModes(state,options);
    ranges={sync:intervals(scanModes(state,o,"sync")),jitter:intervals(scanModes(state,o,"jitter"))};
    renderRanges(ranges,o);
    preview(report.winner);
  }
  function choose(key){showInputs();apply({...modePresets[key]},key)}
  function input(key,value){apply({...options,[key]:value})}
  function save(){
    const data={schema:"compute-lab.execution-modes.v1",synthetic:true,task:{gib:8,baseMs:520,prompt:128,tokens:32,requestMB:1,replyMB:.04},
      topology:{nodes:state.nodes,edges:state.edges,origin:state.origin,disabled:[...state.disabled],requirements:state.requirements},
      options,preset,view,report,ranges};
    const a=document.createElement("a");
    a.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
    a.download="execution-modes.json";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
  }
  $("save-modes").onclick=save;
  return {
    open(s){state=s;report=null;choose("default")},
    close(){pause();$("toggle").disabled=$("restart").disabled=false},
    recalc(){apply(options,preset)},
    context:()=>({options,report,view}),
    route(){
      const r=row();
      return {selected:r?.hosts[0],hosts:r?.hosts??[],path:r?.legs.length?r.legs.flatMap(l=>l.path):r?.hosts??[],edgeIds:r?.legs.flatMap(l=>l.edgeIds)??[]};
    },
    attach(p,d){paths=p;dot=d;paint()},
    restart(){pause();phase=pos=0;paint();play()},
    toggle(){if(frame)pause();else play()},
    skip(n){pause();phase=Math.min(steps.length-1,Math.max(0,phase+n));pos=phase===steps.length-1?1:steps[phase].leg ? .5 : 0;paint()}
  };
}
