// All displayed values come from a single lab run. A frame is an illustration,
// never a live network transfer or a wall-clock measurement of inference.
const letter = id => id==="near"?"A":"B";
const hosts = {near:"近端 A",far:"遠端 B"};
const pathNames = {ethernet:"有線",wifi:"Wi-Fi",relay:"中繼"};
const round = n => Number(n.toFixed(2));
const ms = n => n == null ? "—" : round(n)+" ms";
const clip = n => Math.max(0,Math.min(1,n));
const label = text => `<div class="j-label">${text}</div>`;
const note = text => `<p class="j-note">${text}</p>`;
const chips = items => `<div class="j-chips">${items.map(x=>`<span>${x}</span>`).join("")}</div>`;
const packet = (c="") => `<div class="j-track ${c}"><i data-packet></i></div>`;
const bar = (n,max,c="") => `<div class="j-bar"><i class="${c}" style="width:${100*clip(n/max)}%" data-grow></i></div>`;
const fill = (el,p)=>el.style.transform="scaleX("+clip(p)+")";
const travel = (el,p)=>el.style.left=(100*clip(p))+"%";
function revealText(text,p){
  const chars=Array.from(text);
  return chars.slice(0,Math.ceil(chars.length*clip(p))).join("");
}
function inbox(r,e) {
  return {
    html:`${label("會議整理 · 這一筆的要求")}<div class="j-paper"><div class="j-message"></div></div>
      <div class="j-flow"><span>使用者</span>${packet()}<b>排程器</b></div>
      ${chips(["模型需求 "+r.job.requiredGiB+" GiB","估算輸入 "+r.job.requestMB+" MB","估算回傳 "+r.job.responseMB+" MB"])}
      ${note("傳輸量是模擬假設，與畫面上這句話的字數無關。")}`,
    tick(el,p){
      el.querySelector(".j-message").textContent=revealText(e.prompt,p*1.6);
      travel(el.querySelector("[data-packet]"),(p-.45)*2.2);
    }
  };
}
function replay(r) {
  const samples=r.trace, chart=["ethernet","wifi"];
  const high=Math.max(1,...samples.flatMap(t=>chart.map(k=>t.probes[k]??0)));
  const spans=chart.map(key=>{
    const cells=samples.map(t=>{
      const v=t.probes[key];
      return `<i class="${v===null?'lost':key}" style="height:${v===null?10:Math.max(4,100*v/high)}%" title="第 ${t.round} 輪 · ${v===null?'無樣本':ms(v)}"></i>`;
    });
    return `<div class="j-spark"><b>${pathNames[key]}</b><div class="${samples.length>100?'dense':''}">${cells.join("")}</div></div>`;
  }).join("");
  return {
    html:`${label("探測往返時間 · 依取得順序排列")}${spans}
      ${note("兩列用同一刻度。柱越高，回覆越慢。橘色短線代表未配置或未回覆。")}
      ${chips([samples.length+" 輪探測",r.replay.windows+" 組可比較","每組 "+r.replay.windowSize+" 輪"])}`,
    tick(el,p){el.querySelectorAll(".j-spark>div").forEach(row=>row.style.clipPath="inset(0 "+100*(1-clip(p*1.35))+"% 0 0)")}
  };
}
function path(r) {
  const entries=Object.entries(r.paths);
  return {
    html:`${label("連到 B 的三條候選路徑")}
      ${entries.map(([k,d])=>`<div class="j-line ${k===r.activePath?"picked":""}">
        <b>${pathNames[k]}</b>${packet(d.eligible?"":"off")}<span>${d.eligible?"P95 "+ms(d.p95):"不可用"}</span>
        <strong>${k===r.activePath?"選用":d.eligible?"備選":"排除"}</strong></div>`).join("")}
      ${note("比較最近 6 輪的延遲和漏包。換路前會先等候選路徑持續領先。")}
      ${chips(r.activePath?[pathNames[r.activePath]+" · 評分 "+round(r.paths[r.activePath].score),"假設頻寬 "+r.farMbps+" Mbps"]:["無路徑可用","排除遠端 B"])}`,
    tick(el,p){
      el.querySelectorAll("[data-packet]").forEach((dot,i)=>{
        const v=entries[i][1];
        const t=clip(p/(.38+.003*(v.p95??80)));
        travel(dot,v.eligible?1-Math.abs(2*t-1):t*.55);
        dot.style.opacity=v.eligible?1:clip(3*(1-t));
      });
    }
  };
}

const reasons={FOREGROUND:"本機有人使用",POWER:"離開外接電源",READY:"可外借"};
function capacity(r,id) {
  const places=id==="place";
  const size=r.job.requiredGiB;
  const scale=Math.max(size,...r.workers.map(w=>w.capacityGiB));
  const lines=r.workers.map(w=>{
    const route=r.placement.routes.find(row=>row.id===w.id);
    const available=r.eligible[w.id];
    const explain=!available?(w.id==="near"?(reasons[r.guard.reason]??"暫停借用"):"連線中斷"):
      !places?(w.id==="near"?"閒置，可借用":"可連線，假設可借"):route.totalMs==null?"差 "+(size-w.capacityGiB)+" GiB":"預估 "+ms(route.totalMs);
    const parts=route.parts;
    const detail=places&&parts?note(`往返與傳輸 ${ms(parts.rtt+parts.upload+parts.download)}　排隊 ${ms(parts.queue)}　計算 ${ms(parts.compute)}`):"";
    return `<div class="j-card ${available?"":"muted-card"}">
      <div class="row"><b>${hosts[w.id]} · ${w.capacityGiB} GiB</b><strong>${explain}</strong></div>
      <div class="j-budget">${bar(w.capacityGiB,scale,w.id)}${places?`<i class="j-target" style="left:${size/scale*100}%"></i>`:""}</div>${detail}</div>`;
  });
  return {
    html:`${label(places?"整份模型放進單一主機 · 白線為 "+size+" GiB":"檢查桌機使用狀況與遠端可達性")}
      ${lines.join("")}
      ${note(places?(r.chosen?"整機估時包含來回、傳輸、排隊與計算。":"整機放不下時，才檢查能否由兩台一起承接。"):"顯存條顯示各機預算。被排除的主機不計入可用容量。")}`,
    tick(el,p){el.querySelectorAll("[data-grow]").forEach((element,i)=>fill(element,p*1.8-i*.45))}
  };
}

function allocation(r,e) {
  const size=r.job.requiredGiB;
  const compute=e.stages.reduce((s,t)=>s+(t.end-t.start)/size*r.workers.find(w=>w.id===t.id).computeMs,0);
  return {
    html:`${label("模型共 "+size+" 層 · 每格假設占 1 GiB")}
      <div class="j-layers">${Array.from({length:size},(_,i)=>`<i class="${e.stages.find(s=>i>=s.start&&i<s.end)?.id??""}"></i>`).join("")}</div>
      <div class="j-pair">${e.stages.map(s=>`<div class="j-card"><span>${hosts[s.id]} · 第 ${s.start+1}–${s.end} 層</span><b>${s.end-s.start} GiB</b></div>`).join("")}</div>
      ${chips(e.planMs==null?["沒有可用配置"]:["計算 "+ms(compute),"階段間傳輸 "+ms(e.planMs-compute),"合計 "+ms(e.planMs)])}
      ${note("這是模型內部一輪的估時，尚未計入客戶端傳輸、暖機與排隊。")}`,
    tick(el,p){el.querySelectorAll(".j-layers i").forEach((cell,i)=>cell.style.opacity=.13+.87*clip(1.5*p*size-i))}
  };
}

function deploy(e) {
  const nodes=e.descriptor?.nodes??[];
  return {
    html:`${label("Dora · 依顯存預算固定工作位置")}
      ${nodes.map((n,i)=>`<div class="j-flow j-card"><span>階段 ${i+1} · ${e.stages[i].mib/1024} GiB</span>${packet()}<strong>主機 ${letter(n.deploy.machine)}</strong></div>`).join("")}
      ${chips(e.lock?["pinned.yml","lock.json","mesh.toml"]:["pinned.yml","單機不需要分層鎖定檔"])}
      ${note("這些是示例設定檔。此頁不會啟動實體主機上的程序。")}`,
    tick(el,p){el.querySelectorAll("[data-packet]").forEach((dot,i)=>travel(dot,p*1.9-.62*i))}
  };
}

function warm(e){
  const stages=e.stages;
  const warmed=stages.map(s=>e.events.includes("WARM_"+s.id.toUpperCase()));
  return {
    html:`${label("一起預約，等每個階段確認就緒")}
      ${stages.map((s,i)=>`<div class="j-card"><div class="row"><b>${hosts[s.id]} · 預約 ${s.mib/1024} GiB</b><strong class="j-ack"></strong></div>
        ${bar(1,1,warmed[i]?s.id:"failure")}</div>`).join("")}
      ${note("只要有一台沒有就緒，整組停止，不送出推論請求。")}`,
    tick(el,p){
      el.querySelectorAll("[data-grow]").forEach((node,i)=>{
        const t=clip(p*1.23*stages.length-i);
        fill(node,t*(warmed[i]?1:.65));
        el.querySelectorAll(".j-ack")[i].textContent=t>=1?(warmed[i]?"✓ 就緒":"✕ 未就緒"):t===0?"已預約":"暖機中…";
      });
    }
  };
}

function infer(r,e) {
  const nodes=e.stages;
  const gateway=hosts[nodes[0].id];
  const rejected=e.provider?.httpStatus!==200;
  const blocks=nodes.map((s,i)=>`<div class="j-worker ${s.id}">
    <b>${hosts[s.id]}</b><span>第 ${s.start+1}–${s.end} 層</span>
    <div class="j-layers">${Array.from({length:s.end-s.start},()=>`<i class="${s.id}"></i>`).join("")}</div>
  </div>`);
  return {
    html:`${label("推論入口 · "+gateway)}
      <div class="j-flow"><span>請求</span>${packet()}<strong>${gateway}</strong></div>
      ${rejected?'<div class="j-card j-issue">HTTP 409 · 服務暫時不可用</div>':
        `<div class="j-chain">${blocks.join('<div class="j-hop"><span>傳中間結果</span>'+packet()+'</div>')}</div>`}
      <div class="j-flow"><span>${rejected?"錯誤狀態":"回應待驗證"}</span>${packet()}<strong>入口</strong></div>
      ${note(rejected?"本次請求被拒，沒有推論結果。":nodes.length===2?
        "示範一輪分層計算。假設兩個方向各傳 0.25 MB，估計傳輸與往返共 "+ms(r.rttMs+4000/r.farMbps)+"。":
        "整份模型在同一台電腦上計算，不需在兩張顯卡間傳送中間結果。")}`,
    tick(el,p){
      const dots=el.querySelectorAll("[data-packet]");
      travel(dots[0],p*6);
      if(dots.length===3)travel(dots[1],(p-.41)*7);
      travel(dots[dots.length-1],1-clip((p-.81)*6));
      el.querySelectorAll(".j-worker").forEach((worker,i)=>{
        const t=nodes.length===1?(p-.16)/.64:(p-(i===0 ? .16 : .56))/.25;
        const cells=worker.querySelectorAll("i");
        cells.forEach((cell,j)=>cell.style.opacity=.12+.88*clip(t*cells.length-j));
      });
    }
  };
}

function verify(e) {
  const {target,servedBy,httpStatus}=e.provider;
  const first=e.stages[0].id;
  const labelOf=id=>!id?"未標明":id===target?hosts[first]:hosts[first==="near"?"far":"near"];
  const checks=[
    ["請求狀態","HTTP "+httpStatus,httpStatus===200],
    ["回應來源","指定 "+labelOf(target)+" · 收到 "+labelOf(servedBy),target===servedBy],
    ["回應內容",e.verified?"含有文字":"缺少有效文字",e.verified]
  ];
  const stop=checks.findIndex(([, ,ok])=>!ok);
  return {
    html:`${label("收到回應後，按順序核對三件事")}
      ${checks.map(([k,v,ok],i)=>{
        const skipped=stop>=0&&i>stop;
        return `<div class="j-check"><b>${k}</b><span>${skipped?"未執行":v}</span>
          <strong class="${!ok&&!skipped?"j-issue":""}">${skipped?"略過":ok?"✓ 通過":"✕ 拒收"}</strong></div>`;
      }).join("")}
      ${note("核對的是入口回報的來源和文字格式，無法單靠這些資訊證明 GPU 實際執行或內容正確。")}`,
    tick(el,p){
      el.querySelectorAll(".j-check").forEach((node,i)=>node.style.opacity=.12+.88*clip(p*3.75-i));
    }
  };
}

function migrate(r,e) {
  const m=e.migration;
  if(!m)return {
    html:`${label("同批後續工作 · 能否整份搬到另一台？")}
      ${r.workers.map(w=>`<div class="j-card"><div class="row"><b>${hosts[w.id]}</b>
        <strong>${r.eligible[w.id]?w.capacityGiB+" GiB 可借":"不可用"}</strong></div>
        ${bar(r.eligible[w.id]?w.capacityGiB:0,r.job.requiredGiB,w.id)}</div>`).join("")}
      ${note("模型需要 "+r.job.requiredGiB+" GiB。沒有另一台可單獨接手，略過整機搬移。")}`,
    tick(el,p){el.querySelectorAll("[data-grow]").forEach((node,i)=>fill(node,p*1.7-i*.4))}
  };
  const max=Math.max(1,...m.plans.map(v=>v.total));
  const titles={STAY:"留在 "+letter(m.from),RESTORE:"搬進度到 "+letter(m.to),RESTART:"在 "+letter(m.to)+" 重算"};
  return {
    html:`${label("同批後續工作 · 預估還要多久？")}
      ${m.plans.map(v=>`<div class="j-cost ${m.action===v.mode?"picked":""}">
        <b>${titles[v.mode]}</b>${bar(v.total,max,m.action===v.mode?"near":"far")}<strong>${round(v.total)} 秒</strong></div>`).join("")}
      ${note("假設後續工作可存檔，成本包含停機、傳檔、暖機或重算。這裡只估算，不搬移已完成的推論。")}`,
    tick(el,p){el.querySelectorAll("[data-grow]").forEach(node=>fill(node,p*1.3))}
  };
}

function done(r,e){
  const released=e.events.includes("RELEASED");
  const detail=e.verified?e.stages.map(s=>letter(s.id)+" 第 "+(s.start+1)+"–"+s.end+" 層").join(" → "):
    e.dispatched?"拒收回覆":released?"未派工":"未預約";
  return {
    html:`${label(e.verified?"完成 · 已交付這筆會議待辦":"停止 · 沒有交付答案")}
      <div class="j-note">${e.prompt}</div>
      <div class="j-paper ${e.verified?"":"j-error"}"><span>${e.verified?"模擬回覆":"中止原因"}</span><div class="j-message"></div></div>
      ${chips([detail,...(released?["已釋放預約"]:[])])}
      ${note(e.verified?"文字是預設示例，動畫速度不代表實際推論速度。":"可切換上方情境或調整下方參數重跑。")}`,
    tick(el,p) {
      el.querySelector(".j-message").textContent=e.verified?revealText(e.response,p*1.65):e.reason;
    }
  };
}

export function scene(id,{routing:r,execution:e}) {
  switch(id){
    case "inbox":return inbox(r,e);
    case "replay":return replay(r);
    case "path":return path(r);
    case "guard":case "place":return capacity(r,id);
    case "split":return allocation(r,e);
    case "deploy":return deploy(e);
    case "warm":return warm(e);
    case "infer":return infer(r,e);
    case "verify":return verify(e);
    case "migrate":return migrate(r,e);
    case "done":return done(r,e);
    default:throw Error("UNKNOWN_SCENE");
  }
}
