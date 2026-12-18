import {runLab, defaults, presets} from "./lab.mjs";
import {trials} from "./evidence.mjs";
import {createJourney} from "./journey.mjs";
import {mountRuntime} from "./runtime-player.mjs";
import {recorded} from "./runtime-sample.mjs";
import {mountBatch} from "./batch-player.mjs";
import {batchSample} from "./batch-sample.mjs";

const $=id=>document.getElementById(id);
const names=["rtt-replay-lab","desktop-lending-guard","stage-gang-lab","multi-nic-path-selector","network-aware-placement","adaptive-workload-migration","dora-placement-planner","mesh-llm-bridge"];
const scenario={split:"模型分層",remote:"遠端閒置",jitter:"網路抖動",interrupted:"前景搶占",down:"網路中斷",warm:"暖機失敗",mismatch:"回應錯置",migrate:"工作遷移"};
const labels={near:"近端 A",far:"遠端 B"};
const paths={ethernet:"有線",wifi:"Wi-Fi",relay:"中繼",null:"無可用路徑"};
const fields=[
  ["requiredGiB","模型需求","GiB",1,32,1],["nearGiB","近端可借","GiB",1,32,1],["farGiB","遠端可借","GiB",1,32,1],
  ["queueMs","近端排隊","ms",0,500,10],["farMbps","遠端頻寬上限","Mbps",10,1000,10],["requestMB","請求大小","MB",0,10,0.5]
];
const flags={foreground:"近端使用者回來工作",plugged:"近端接上電源",failWarm:"模擬暖機失敗"};
const switches={net:["網路狀況",{normal:"穩定",jitter:"有線延遲突增",relay:"只剩中繼",outage:"全斷"}],
  providerFault:["服務端回應",{ok:"符合指定節點",wrong:"其他節點回應",missing:"來源不明",offline:"節點離線",gone:"HTTP 409",empty:"缺少內容",model:"模型不符"}]};
const units=Object.fromEntries(fields.map(([id,,unit])=>[id,unit]));
let state, files, reading, generation=0;
const journey=createJourney($("journey"),names);
$("presets").innerHTML=Object.entries(scenario).map(([id,name])=>`<button id="preset-${id}" data-key="${id}">${name}</button>`).join("");
$("knobs").innerHTML=fields.map(([id,title,,min,max,step])=>
  `<label><span class="row">${title}<output id="out-${id}" for="${id}"></output></span><input type="range" id="${id}" min="${min}" max="${max}" step="${step}"></label>`).join("")+
  Object.entries(switches).map(([id,[title,opts]])=>`<label>${title}<select id="${id}">${Object.entries(opts).map(([value,label])=>`<option value="${value}">${label}</option>`).join("")}</select></label>`).join("")+
  Object.entries(flags).map(([id,title])=>`<label><input type="checkbox" id="${id}">${title}</label>`).join("");
function highlight(key) {
  for(const b of $("presets").children)b.setAttribute("aria-pressed",String(b.dataset.key===key));
}
function reset(key) {
  generation++;
  state={...defaults,...presets[key]};
  files={};reading=new Set();
  for(const id of ["near","far","trace"])$(id).value="";
  for(const [id,value] of Object.entries(state)){
    if(typeof value==="boolean")$(id).checked=value;
    else $(id).value=value;
  }
  highlight(key);render();
}
$("reset").onclick=()=>reset("split");
for(const b of $("presets").children)b.onclick=()=>reset(b.dataset.key);
$("knobs").oninput=({target:t})=>{
  state[t.id]=t.type==="checkbox"?t.checked:t.type==="range"?t.valueAsNumber:t.value;
  highlight("");render();
};
for(const id of ["near","far","trace"])$(id).onchange=async()=>{
  const file=$(id).files[0], token=generation, pending=Symbol();
  if(!file)return;
  const current=reading;
  current.add(pending);highlight("");render();
  let value=null;
  try{
    if(file.size<=262144)value=JSON.parse((await file.text()).replace(/^\uFEFF/,""));
  }catch{ /* an invalid input must stop planning */ }
  current.delete(pending);
  if(token!==generation)return;
  if($(id).files[0]===file)files[id]=value;
  render();
};
function save(file,value){
  const data=typeof value==="string"?value:JSON.stringify(value,null,2)+"\n";
  const url=URL.createObjectURL(new Blob([data],{type:"text/plain;charset=utf-8"}));
  const a=document.createElement("a");a.href=url;a.download=file;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
const fmt=n=>n==null?"—":Number(n.toFixed(1));
function render(){
  for(const [id] of fields)$("out-"+id).textContent=state[id]+" "+units[id];
  for(const [key,id] of [["near","nearGiB"],["far","farGiB"],["trace","net"]]){
    $(id).disabled=Object.hasOwn(files,key);
    if($(id).disabled&&id!=="net")$("out-"+id).textContent="取自檔案";
  }
  const panel=$("report");
  if(reading.size){journey.block("讀取檔案中…");panel.innerHTML='<div class="panel">讀取檔案中…</div>';return}
  let result;
  try{result=runLab(state,files)}
  catch(e){
    const issue=/^(WINDOWS_CODE_\d{1,3}|INSUFFICIENT_FREE_MEMORY|INVALID_PROBES|HOST_NOT_READY)$/.test(e.message)?e.message:"INVALID_INPUT";
    journey.block("已停止規劃 · "+issue+"。請檢查匯入檔案或點選上方情境重設。");
    panel.innerHTML=`<div class="panel stack"><h2>已停止規劃</h2><p>${issue}</p><p>請確認主機可用、顯存足夠，並使用測試工具產生的 JSON。可重新選檔，或按「重設」清除全部資料。</p></div>`;
    return;
  }
  journey.show(result,document.querySelector("#presets [aria-pressed=true]")?.dataset.key);
  if($("sim").hidden)journey.pause();
  const {routing:r,execution:e}=result, layers=r.job.requiredGiB, active=r.activePath;
  const chosen=labels[r.chosen];
  const place=e.mode==="split"?"雙機分層":e.mode==="single"?chosen+" 單機執行":"無法配置";
  const headline={SERVED:place,WARM_FAILED:"暖機失敗，取消派工",PROVIDER_FAILED:e.dispatched?"回應未通過驗證":"派工前檢查失敗",REJECTED:"沒有可行配置"}[e.status];
  const total=r.workers.reduce((n,w)=>n+(r.eligible[w.id]?w.capacityGiB:0),0);
  const why={SERVED:e.mode==="split"?"任一台的可借顯存都不足，兩台合計可用 "+total+" GiB。先預約兩台，等全部暖機成功才送出請求。":
    "符合容量和使用條件的單機中，"+chosen+" 的預估完成時間最短。單機時間包含排隊、往返、傳輸與計算。",
    WARM_FAILED:"整組資源已釋放，沒有送出推論請求。",PROVIDER_FAILED:"此條件下不接受推論結果。原因為 "+e.reason+"。",
    REJECTED:"可用顯存合計 "+total+" GiB，需求 "+layers+" GiB。請查看下方的主機借用和網路狀態。"}[e.status];
  const host=w=>{
    const stage=e.stages.find(s=>s.id===w.id), ok=r.eligible[w.id];
    const desc=!ok?w.id==="near"?"暫停借用":"無法連線":stage?"第 "+(stage.start+1)+"–"+stage.end+" 層":"未配置";
    return `<div class="host ${w.id}"><small>${labels[w.id]} · ${files[w.id]?"快照":"手動"}</small><b>${w.capacityGiB} GiB</b><span>${desc}</span></div>`;
  };
  const bar=Array.from({length:layers},(_,i)=>`<i class="${e.stages.find(s=>i>=s.start&&i<s.end)?.id??""}"></i>`).join("");
  const row=(id,title,desc)=>`<li><a href="../${names[id-1]}/">0${id}　${title} ↗</a><span>${desc}</span></li>`;
  const rates=r.placement.routes.map(w=>labels[w.id]+" "+(w.totalMs===null?"不符條件":fmt(w.totalMs)+" ms")).join("　");
  const rep=r.replay.rows.find(s=>s.policy==="recentP95");
  const orig={synthetic:"模擬",loopback:"本機回環",lan:"LAN 紀錄"}[result.inputs.rtt];
  const samples=r.trace.map(t=>t.probes.ethernet), max=Math.max(1,...samples);
  const m=e.migration;
  const how=m?({RESTORE:"從檢查點復原",RESTART:"從頭執行",STAY:"保留原機",WAIT:"等待"}[m.action]??m.action):null;
  const downloadable={"simulation.json":result,"pinned.yml":e.descriptor,"lock.json":e.lock,"mesh.toml":e.toml};
  panel.innerHTML=`<section class="panel summary">
    <div class="row"><div class="eyebrow">決策模擬　/　${layers} GiB</div><small>${orig} RTT · ${e.status}</small></div>
    <h2 id="decision" class="${e.verified?"":"warn"}">${headline}</h2><p class="explain">${why}</p>
    <div class="map">${host(r.workers[0])}<div class="link">${paths[active]}<i class="wire ${active?"":"off"}"></i>
      ${active?"P95 "+fmt(r.rttMs)+" ms":"遠端停用"}</div>${host(r.workers[1])}</div>
    <div class="layers" aria-hidden="true">${bar}</div>
    <div class="row legend"><span>每格 1 GiB · 模擬層</span><span>${e.stages.map(s=>labels[s.id]+" "+(s.end-s.start)+" 層").join("　")||"未配置"}</span></div>
    </section>
    <section class="panel"><div class="row"><h2>決策過程</h2><small>點選名稱，打開原實驗</small></div>
      <ol class="steps">
      ${row(1,"延遲回放",rep?"最近 P95 策略的回放結果為 "+fmt(rep.p95Ms)+" ms（P95），共 "+r.replay.windows+" 個視窗。":"連續成對樣本不足，略過策略比較。")}
      ${row(4,"路徑選擇",active?paths[active]+" · 最近視窗未回覆 "+fmt(100*r.paths[active].loss)+"% · 假設 "+r.farMbps+" Mbps":"所有路徑皆無法使用，排除遠端。")}
      ${row(2,"桌機借用",({READY:"近端可借用。",FOREGROUND:"前景工作優先，停止借用。",POWER:"已離開外接電源，停止借用。"}[r.guard.reason]??r.guard.reason)+" "+r.guard.action)}
      ${row(5,"整機選擇",rates)}
      ${row(3,"分層預約",e.stages.length?place+" · "+(e.ready?"暖機通過":"暖機未通過")+" · 已釋放資源":"未預約任何主機。")}
      ${row(7,"部署計畫",e.descriptor?"已產生 "+e.stages.length+" 個 Dora 節點"+(e.lock?"與 Mesh 分層設定。":"。"):"無配置可匯出。")}
      ${row(8,"推論驗證",e.verified?"已核對來源。模擬回覆「"+e.response+"」":(e.dispatched?"拒收回應。":"未送出請求。")+" "+e.reason)}
      ${row(6,"工作遷移",m?"後續批次任務建議"+how+"，預估節省 "+fmt(m.savedSeconds)+" 秒。":e.mode==="split"?"模型無法放進單台主機，略過整機遷移。":"不適用 · "+e.migrationReason)}
      </ol>
      <details><summary>查看有線 RTT 與事件紀錄</summary>
      <div class="series" aria-hidden="true">${samples.map(t=>`<i style="height:${t===null?8:Math.max(3,t/max*100)}%" class="${t===null?"missing":""}"></i>`).join("")}</div>
      <small>依探測順序排列，共 ${samples.length} 輪。橘色表示未回覆或未設定。峰值 ${samples.some(t=>t!=null)?fmt(Math.max(...samples))+" ms":"無"}。</small>
      <p class="muted">${e.events.join(" → ")}</p></details>
    </section>
    <section class="panel stack"><h2>匯出這次模擬</h2>
      <div class="row exports">${Object.keys(downloadable).filter(k=>downloadable[k]).map(k=>`<button data-file="${k}">↓ ${k}</button>`).join("")}</div>
      <p class="muted">設定檔使用示例節點和模型，供檢查格式與重現安排。尚未啟動 Dora、Mesh-LLM 或搬移工作。</p>
    </section>`;
  for(const b of panel.querySelectorAll("[data-file]"))b.onclick=()=>save(b.dataset.file,downloadable[b.dataset.file]);
}
const median=trials.map(t=>t.wallMs).sort((a,b)=>a-b)[Math.floor(trials.length/2)];
$("cpu").innerHTML=`<div class="row"><div><div class="eyebrow">單機 CPU　/　已記錄的本機實測</div><h2>llama.cpp 實際生成 24 個 token</h2></div>
 <div><div class="metric">${median.toFixed(1)} ms</div><small>5 次最終請求中位數</small></div></div>
 <p>同一台 Windows PC 上有兩個原生 llama-server 程序，分別使用 1 與 2 條 CPU 執行緒，載入相同的 stories15M Q4_0。每次先各生成 8 個 token 估時，再由第 5 個實驗的演算法選一個程序完成整份請求。</p>
 <table><thead><tr><th>回合</th><th>1 執行緒<br>預估 ms</th><th>2 執行緒<br>預估 ms</th><th>選用<br>執行緒</th><th>實測<br>ms</th></tr></thead>
 <tbody>${trials.map((t,i)=>`<tr><td>0${i+1}</td><td>${fmt(t.firstMs)}</td><td>${fmt(t.secondMs)}</td><td>${t.selected}</td><td><strong>${t.wallMs.toFixed(2)}</strong></td></tr>`).join("")}</tbody></table>
 <p class="muted">此表為固定紀錄，不隨上方參數改變。時間包含本機 HTTP 往返，未計入啟動、載入與校準。這組小模型資料無法推算多機 GPU 效能。</p>
 <div class="row"><button id="evidence">↓ 實測紀錄 JSON</button><a href="https://github.com/jonathanttt/compute-lab-integration/blob/main/HARDWARE.md">在自己的電腦上重跑 ↗</a></div>`;
$("evidence").onclick=()=>save("cpu-trials.json",trials);
const runtime=mountRuntime($("runtime"),recorded);
$("download-run").onclick=()=>save("rust-cpu-run.json",recorded);
const batch=mountBatch($("batch-run"),batchSample);
$("download-batch").onclick=()=>save("rust-batch-run.json",batchSample);
const modes=["batch","real","sim"];
function showMode(active){
  for(const id of modes){
    $(id).hidden=id!==active;
    $("show-"+id).setAttribute("aria-pressed",String(id===active));
  }
  if(active!=="sim")journey.pause();
  if(active!=="batch")batch.pause();
  if(active!=="real")runtime.pause();
  if(active==="batch")batch.play();
  if(active==="real")runtime.play();
  if(active==="sim"&&!state)reset("split");
}
for(const id of modes)$("show-"+id).onclick=()=>showMode(id);
showMode(["#cpu","#sim"].includes(location.hash)?"sim":location.hash==="#real"?"real":"batch");
