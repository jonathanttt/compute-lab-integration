// Local replay only. Validate consistency before touching the DOM. A valid
// file is a set of measurements supplied by the user, not proof of origin.
function check(ok){
  if(!ok)throw new Error("INVALID_BATCH");
}
function shape(o,keys){
  const expected=keys.split(" ");
  check(o && typeof o==="object" && !Array.isArray(o) &&
    Object.keys(o).length===expected.length && expected.every(k=>Object.hasOwn(o,k)));
}
function size(a,n){check(Array.isArray(a)&&a.length===n)}
const duration=x=>Number.isFinite(x)&&x>=0&&x<=86400000;
const positive=x=>duration(x)&&x>0;
const close=(x,y)=>Number.isFinite(x)&&Number.isFinite(y)&&Math.abs(x-y)<1e-6;
const maybe=(x,y)=>y===null?x===null:close(x,y);
const clean=s=>typeof s==="string"&&s.length<=8192&&s.trim()&&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s);
const lane=i=>i===0?"A":"B";
const kind=i=>["短","中","長"][i];
const firstWin=(setup,saving)=>saving>0?Math.floor(setup/saving)+1:null;
const avg=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null;

function answer(a,budget,id){
  shape(a,"tokens text finish wallMs");
  check(clean(a.text)&&Number.isInteger(a.tokens)&&a.tokens>0&&a.tokens<=budget&&positive(a.wallMs));
  check(a.finish==="stop");
  if(id===0){check(["小安","週五","網路測試報告"].every(s=>a.text.includes(s)));return}
  const nums=a.text.split(",").map(s=>s.trim());
  check(nums.length===id*10&&nums.every((s,i)=>/^\+?[0-9]+$/.test(s)&&Number(s)===i+1));
}
function estimate(p,w){
  return p.calibrationMs+(w.budget-p.calibrationTokens)*(p.decodeMs/(p.calibrationTokens-1))+p.jitterMs;
}

function validatePairs({trials,workloads,comparison:c,profiles}){
  shape(c,"pairs comparable excluded wrong wrongRate minRegretMs totalRegretMs meanRegretMs extraSetupMs meanSavingsMs breakEvenRequests");
  size(trials,6);size(c.pairs,6);
  const regret=[],savings=[],visits=[[],[],[]];
  let serial=0;
  trials.forEach((t,i)=>{
    shape(t,"id jobId order answers");
    check(t.id===i&&[0,1,2].includes(t.jobId));
    size(t.order,2);size(t.answers,2);
    check([0,1].includes(t.order[0])&&t.order[1]===1-t.order[0]);
    visits[t.jobId].push(t.order[0]);
    const p=c.pairs[i];
    shape(p,"id predictedMs actualMs tokens sameText comparable predictedWinner actualWinner regretMs");
    size(p.predictedMs,2);size(p.actualMs,2);size(p.tokens,2);
    check(p.id===i&&p.predictedMs.every(positive));
    t.answers.forEach((a,k)=>{
      answer(a,workloads[t.jobId].budget,t.jobId);
      check(close(p.actualMs[k],a.wallMs)&&p.tokens[k]===a.tokens);
      check(close(p.predictedMs[k],estimate(profiles[k],workloads[t.jobId])));
      serial+=a.wallMs;
    });
    const [x,y]=t.answers;
    const same=x.text===y.text&&x.finish===y.finish;
    const candidate=p.predictedMs[0]<=p.predictedMs[1]?0:1;
    const valid=same&&x.tokens===y.tokens;
    check(p.sameText===same&&p.comparable===valid&&p.predictedWinner===lane(candidate));
    if(!valid){check(p.actualWinner===null&&p.regretMs===null);return}
    const [a,b]=p.actualMs,extra=p.actualMs[candidate]-Math.min(a,b);
    check(p.actualWinner===(a===b?"tie":a<b?"A":"B")&&close(p.regretMs,extra));
    regret.push(extra);savings.push(a-b);
  });
  check(visits.every(v=>v.length===2&&v[0]!==v[1]));
  const n=regret.length,wrong=regret.filter(x=>x>0).length;
  check(c.comparable===n&&c.excluded===6-n&&c.wrong===wrong&&maybe(c.wrongRate,n?wrong/n:null));
  check(maybe(c.minRegretMs,n?Math.min(...regret):null)&&maybe(c.meanRegretMs,avg(regret)));
  check(close(c.totalRegretMs,regret.reduce((a,b)=>a+b,0))&&maybe(c.meanSavingsMs,avg(savings)));
  check(close(c.extraSetupMs,profiles[1].loadMs+profiles[1].calibrationMs));
  check(c.breakEvenRequests===firstWin(c.extraSetupMs,c.meanSavingsMs)&&
    (c.breakEvenRequests===null||Number.isSafeInteger(c.breakEvenRequests)));
  return serial;
}

function validateBurst({burst:b,workloads,profiles}){
  shape(b,"foregroundAtMs guardMs historyMs elapsedMs jobs");
  size(b.historyMs,5);size(b.jobs,6);
  check(b.historyMs.every(positive)&&positive(b.elapsedMs));
  const sorted=b.historyMs.slice().sort((a,z)=>a-z);
  check(positive(b.foregroundAtMs)&&duration(b.guardMs)&&close(sorted[2],b.foregroundAtMs)&&
    close(b.guardMs,sorted[2]-sorted[0]));
  let previous=0;
  const finished=[0,0],counts=[0,0];
  b.jobs.forEach((j,i)=>{
    shape(j,"id jobId atMs decision queueMs elapsedMs completedMs answer");
    check(j.id===i&&[0,1,2].includes(j.jobId)&&duration(j.atMs)&&j.atMs>=previous);
    previous=j.atMs;
    answer(j.answer,workloads[j.jobId].budget,j.jobId);
    check(duration(j.queueMs)&&positive(j.elapsedMs)&&positive(j.completedMs));
    check(j.queueMs+j.answer.wallMs<=j.elapsedMs+0.001&&j.atMs+j.elapsedMs<=j.completedMs+1&&
      j.completedMs<=b.elapsedMs+1);
    shape(j.decision,"selected routes");
    const {selected,routes}=j.decision;
    size(routes,2);
    let best=null;
    routes.forEach((r,k)=>{
      shape(r,"queueMs serviceMs finishMs blocker pending");
      check(duration(r.queueMs)&&positive(r.serviceMs)&&close(r.finishMs,j.atMs+r.queueMs+r.serviceMs));
      check(Number.isInteger(r.pending)&&r.pending>=0&&r.pending<=counts[k]);
      check(close(r.serviceMs,estimate(profiles[k],workloads[j.jobId])));
      // Rebuild all known reservations. Releases use the time the controller
      // picked up a result, which can differ from worker completion.
      const prior=b.jobs.slice(0,i).filter(x=>x.decision.selected===k);
      const waiting=prior.slice(prior.length-r.pending);
      const released=prior.slice(0,prior.length-r.pending);
      let ready=released.at(-1)?.completedMs??0,overdue=false;
      check(ready<=j.atMs&&waiting.every(x=>x.completedMs>=j.atMs));
      waiting.forEach((x,m)=>{
        ready=Math.max(ready,x.atMs)+x.decision.routes[k].serviceMs;
        if(m===0&&ready<=j.atMs){overdue=true;ready=j.atMs}
      });
      check(close(r.queueMs,Math.max(0,ready-j.atMs)));
      check([null,"UNAVAILABLE","DRAIN","OVERRUN","FOREGROUND"].includes(r.blocker));
      if(r.blocker==="OVERRUN")check(r.pending>0);
      if(r.blocker!=="UNAVAILABLE"){
        if(k===1&&j.atMs>=b.foregroundAtMs)check(r.blocker==="FOREGROUND");
        else if(overdue)check(r.blocker==="OVERRUN");
        else{
          const drain=k===1&&r.finishMs+b.guardMs>b.foregroundAtMs;
          check(r.blocker===(drain?"DRAIN":null));
        }
      }
      if(r.blocker===null&&(best===null||r.finishMs<routes[best].finishMs))best=k;
    });
    check(best!==null&&selected===best&&j.completedMs>=finished[selected]);
    finished[selected]=j.completedMs;counts[selected]++;
  });
}

export function validateBatch(r){
  shape(r,"schema mode modelSha256 profiles workloads trials comparison burst released totalMs");
  check(r.schema==="compute-lab.batch.v1"&&r.mode==="cpu-loopback"&&r.released===true&&positive(r.totalMs));
  check(typeof r.modelSha256==="string"&&/^[a-f0-9]{64}$/i.test(r.modelSha256));
  size(r.profiles,2);size(r.workloads,3);
  let startup=0;
  r.profiles.forEach((p,k)=>{
    shape(p,"threads loadMs healthMs calibrationMs calibrationTokens decodeMs jitterMs");
    size(p.healthMs,8);
    check(p.threads===[2,6][k]&&positive(p.loadMs)&&positive(p.calibrationMs)&&positive(p.decodeMs));
    check(Number.isInteger(p.calibrationTokens)&&p.calibrationTokens>=2&&p.calibrationTokens<=16);
    const probes=p.healthMs.filter(x=>x!==null).sort((a,b)=>a-b);
    check(probes.length>=7&&probes.every(duration)&&close(p.jitterMs,probes.at(-1)-probes[Math.floor((probes.length-1)/2)]));
    startup+=p.loadMs+p.calibrationMs;
  });
  r.workloads.forEach((w,i)=>{
    shape(w,"id kind prompt budget");
    check(w.id===i&&w.kind===["short","medium","long"][i]&&w.budget===[24,48,96][i]&&
      clean(w.prompt)&&new TextEncoder().encode(w.prompt).length<=1536);
  });
  check(r.workloads[1].prompt.includes("1 到 10")&&r.workloads[2].prompt.includes("1 到 20"));
  const serial=validatePairs(r);
  validateBurst(r);
  check(startup+serial+r.burst.elapsedMs<=r.totalMs+1);
  return r;
}

export function batchSavings(record){
  const {comparison:c,trials}=record;
  return record.workloads.map(w=>{
    const pairs=c.pairs.filter(p=>p.comparable&&trials[p.id].jobId===w.id);
    const ms=avg(pairs.map(p=>p.actualMs[0]-p.actualMs[1]));
    const count=firstWin(c.extraSetupMs,ms);
    return {ms,count:Number.isSafeInteger(count)?count:null,comparable:pairs.length};
  });
}

const fmt=x=>Number(x.toFixed(1)).toLocaleString("zh-TW",{maximumFractionDigits:1});
const ms=x=>x>0&&x<0.1?"<0.1 ms":fmt(x)+" ms";
const label=i=>"＃"+(i+1);
const cost=(count,gain)=>gain===null?"無可比樣本":gain<=0?"無法回本":count===null?"超出範圍":"第 "+count+" 筆";
const names={DRAIN:"預留交班時間",FOREGROUND:"前景時段",OVERRUN:"前單超時",UNAVAILABLE:"暫不可用"};


const template=`<style>
.bp-view{--jade:#6ce8c5;--sky:#a3cbff;--dim:#bdd8de;--warn:#ffc28e;overflow-wrap:anywhere}
.bp-view .bp-tools{margin:10px 0 12px}
.bp-view .bp-tools button{font-size:13px;padding:7px 10px}
#bp-source{color:var(--accent);font-weight:650}
#bp-error{color:var(--orange);padding-bottom:10px}
.bp-grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:14px}
#bp-title{font-size:clamp(22px,2.7vw,29px);margin-top:6px}
#bp-scene{display:flex;flex-direction:column;justify-content:center;gap:11px;min-height:287px;flex:1;padding:12px 0}
#bp-scene .row{gap:6px}
#bp-scene .j-card{padding:11px 13px}
#bp-scene .j-bar{margin-top:9px}
#bp-scene .j-bar i.far{background:var(--sky)}
#bp-why{min-height:108px}
#bp-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px}
#bp-list button{display:flex;gap:7px;align-items:center;text-align:left;font-size:13px;padding:7px 9px;background:var(--soft);border:1px solid transparent}
#bp-list button:last-child{grid-column:span 2}
#bp-list button:hover{border-color:#76c3aa}
#bp-list span{font:12px ui-monospace,monospace}
#bp-list [aria-current=step]{background:var(--accent);color:white}
#bp-meter{display:flex;gap:4px;margin-bottom:16px}
#bp-meter i{flex:1;height:5px;border-radius:3px;background:#ffffff24;overflow:hidden}
#bp-meter i:before{content:"";display:block;height:100%;background:var(--jade);transform-origin:left;transform:scaleX(var(--p,0))}
#bp-play,#bp-play:hover{background:#a5f4db;color:#10343f;min-width:74px}
#bp-speed{width:auto;color-scheme:dark;background:#224652;color:white;font-size:13px;border-color:#ffffff4d;padding:8px 7px}
#bp-scene table{font-size:13px}
#bp-scene td,#bp-scene th{border-color:#ffffff24;padding:4px 3px}
#bp-scene th{color:var(--dim)}
#bp-scene td:last-child{color:var(--jade)}
#bp-scene .bp-wrong td:last-child{color:var(--warn)}
.bp-stamp{color:var(--jade);font-weight:650}
.bp-forecast{color:var(--warn);font-size:13px}
.bp-line{display:grid;grid-template-columns:58px minmax(0,1fr) 65px;align-items:center;gap:8px;font-size:13px}
.bp-line>span:last-child{text-align:right}
.bp-line[data-status="wait"]{color:var(--dim)}
.bp-line[data-status="run"]{color:var(--jade)}
.bp-line[data-status="queue"]{color:var(--warn)}
.bp-track{position:relative;height:18px;background:#ffffff0e;border-radius:4px}
.bp-track i{position:absolute;inset-block:3px;border-radius:3px}
.bp-track .bp-fg{inset-block:-3px;border-left:1px dashed var(--warn)}
.bp-track .bp-now{inset-block:-2px;width:1px;background:white}
.bp-legend{display:flex;flex-wrap:wrap;gap:5px 12px;font-size:12px;color:var(--dim)}
.bp-legend i{display:inline-block;width:10px;height:9px;margin-right:5px;border-radius:2px}
.bp-slot0{background:var(--jade)}
.bp-slot1{background:var(--sky)}
.bp-queued{background:repeating-linear-gradient(125deg,#ffc28eb3 0 3px,#ffc28e44 3px 6px)}
.bp-ack{background:#ffffff4a}
#bp-answers{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
#bp-answers button{font-size:13px;border-color:#ffffff30;background:#ffffff0d;color:var(--dim);padding:8px 2px}
#bp-answers [aria-pressed=true]{color:var(--jade);border-color:var(--jade);background:#6ce8c515}
#bp-raw{white-space:pre-wrap;font-size:16px;line-height:1.6;max-height:8em;overflow:auto}
#bp-input{max-height:5.2em;overflow:auto}
#bp-inspect{margin-top:15px}
#bp-inspect summary{color:var(--accent)}
#bp-inspect ol{display:grid;grid-template-columns:1fr 1fr;padding:0;gap:10px;list-style:none;margin-bottom:0}
#bp-inspect li{font-size:13px;padding:12px;border:1px solid var(--line);border-radius:10px;background:white;min-width:0}
#bp-inspect p{margin-top:6px;white-space:pre-wrap}
@media(max-width:880px){
  .bp-grid{grid-template-columns:minmax(0,1fr);gap:10px}
  #bp-why{min-height:0}
  #bp-list{grid-template-columns:repeat(4,minmax(0,1fr))}
}
@media(max-width:640px){
  #bp-inspect ol{grid-template-columns:minmax(0,1fr)}
  #bp-list{grid-template-columns:repeat(2,minmax(0,1fr))}
  #bp-speed{font-size:12px;padding:7px}
  #bp-play{min-width:60px}
  #bp-title{font-size:21px}
  .bp-line{grid-template-columns:49px minmax(0,1fr) 52px;gap:5px;font-size:12px}
  #bp-scene table,#bp-answers button{font-size:12px}
  #bp-scene td,#bp-scene th{padding:5px 1px}
  #bp-scene .j-card{padding:9px}
  .bp-view .j-header{font-size:12px}
}
</style>
<div class="bp-view">
  <div class="row bp-tools">
    <div><span id="bp-source"></span>　<small>CPU 實測回放 · B 的前景時間為模擬</small></div>
    <div class="row">
      <button type="button" id="bp-reset" hidden>回到內建紀錄</button>
      <input hidden id="bp-file" type="file" accept=".json,application/json" aria-label="選擇批次實測紀錄">
      <button type="button" id="bp-load">匯入批次 JSON</button>
    </div>
  </div>
  <p id="bp-error" role="alert" hidden></p>
  <div class="bp-grid">
    <section class="j-stage">
      <div class="j-header"><span>Rust × llama.cpp　/　連續派工</span><span id="bp-count"></span></div>
      <h2 id="bp-title"></h2>
      <div id="bp-scene"></div>
      <div id="bp-meter" aria-hidden="true"></div>
      <div class="j-controls">
        <div>
          <button id="bp-play" type="button">▶ 播放</button>
          <button id="bp-replay" type="button">↻ 重播</button>
          <select id="bp-speed" aria-label="批次回放速度"><option value=".5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option></select>
        </div>
        <div><button type="button" id="bp-prev">上一步</button><button type="button" id="bp-next">下一步</button><button type="button" id="bp-end">看結果</button></div>
      </div>
    </section>
    <section class="panel j-why">
      <div class="row"><h2>為什麼這樣做？</h2><small>單機 CPU</small></div>
      <p class="tip" id="bp-why" aria-live="polite"></p>
      <div class="row"><b>從預熱到回覆</b><small>選一步暫停查看</small></div>
      <div id="bp-list"></div>
      <small>動畫已放慢。報告只在此分頁讀取，不會上傳或啟動推論。</small>
    </section>
  </div>
  <details id="bp-inspect">
    <summary>核對六組 A/B 的預估、實測和原始回答</summary>
    <ol></ol>
  </details>
</div>`;

function add(parent,tag,cls,text){
  const n=document.createElement(tag);
  if(cls)n.className=cls;
  if(text!==undefined)n.textContent=text;
  parent.append(n);
  return n;
}
const note=(area,text)=>add(area,"p","j-note",text);
function table(area,columns,rows){
  const t=add(area,"table"),h=add(add(t,"thead"),"tr");
  columns.forEach(x=>add(h,"th",null,x));
  const body=add(t,"tbody");
  return rows.map(cells=>{
    const row=add(body,"tr");
    cells.forEach(x=>add(row,"td",null,x));
    return row;
  });
}

export function batchSteps(record){
  const {profiles,comparison:c,burst:b,trials,workloads}=validateBatch(record);
  const endB=Math.max(0,...b.jobs.filter(j=>j.decision.selected===1).map(j=>j.completedMs));
  const margin=b.foregroundAtMs-endB;
  const handoff=endB===0?"B 沒有接單。":margin>=0?
    "B 最後一筆在模擬前景時刻前 "+ms(margin)+" 收到回覆。":
    "B 最後一筆超出模擬前景時刻 "+ms(-margin)+" 才收到回覆。";
  const steps=[
    {id:"warm",label:"常駐預熱",title:"同一台 CPU，兩個常駐程序",
      why:"先讓 A、B 各載入一次模型。兩邊都做 8 次本機健康檢查，再依序試跑，接下來的 18 次推論可以直接使用這兩個程序。",
      render(area){
        const max=Math.max(...profiles.map(p=>p.loadMs+p.calibrationMs));
        const bars=profiles.map((p,i)=>{
          const box=add(area,"div","j-card"),row=add(box,"div","row");
          add(row,"b",null,lane(i)+" · "+p.threads+" 執行緒");
          add(row,"strong",null,"載入 "+ms(p.loadMs));
          note(box,"試跑 "+p.calibrationTokens+" tokens · "+ms(p.calibrationMs));
          const bar=add(add(box,"div","j-bar"),"i",i?"far":"");
          bar.style.width=(100*(p.loadMs+p.calibrationMs)/max)+"%";
          return bar;
        });
        note(area,"色條為載入加試跑耗時。A/B 對照共 12 次，另派發 6 筆連續請求。");
        return p=>bars.forEach((bar,i)=>bar.style.transform="scaleX("+Math.min(1,Math.max(0,p*3-i))+")");
      }},
    {id:"pairs",label:"A/B 實測",title:"同一題跑兩邊，選對了嗎？",
      why:"短、中、長題各測兩輪，第二輪交換執行順序。文字、停止原因和 token 數都相同才計分。下方可核對原文。少量測試只能說明這次結果。",
      render(area){
        const rows=table(area,["題型","A 實測","B 實測","預選 → 實勝"],c.pairs.map((p,i)=>[
          kind(trials[i].jobId)+" "+(i+1),fmt(p.actualMs[0]),fmt(p.actualMs[1]),p.predictedWinner+" → "+(p.actualWinner==="tie"?"平手":p.actualWinner??"排除")
        ]));
        rows.forEach((row,i)=>row.classList.toggle("bp-wrong",c.pairs[i].regretMs>0));
        add(area,"b","bp-stamp",c.comparable?"選錯 "+c.wrong+" / "+c.comparable+" 組 · 累計多花 "+ms(c.totalRegretMs):"沒有可比的回答");
        note(area,"單位 ms · 排除 "+c.excluded+" 組。兩個程序輪流推論，量測不含排隊。");
        return p=>rows.forEach((row,i)=>row.style.opacity=String(Math.min(1,Math.max(.3,p*10-i))));
      }},
    {id:"cost",label:"回本門檻",title:"多開 B，跑幾筆才划算？",
      why:"假設 A 已經就緒，額外啟動 B 要付一次載入和試跑成本。用同類任務每筆平均省下的時間，推算第一次超過成本的筆數。假設連續執行且負載穩定，這是推估值。",
      render(area){
        add(area,"b","bp-stamp","B 額外啟動成本 "+ms(c.extraSetupMs));
        const rows=batchSavings(record).map((s,i)=>[kind(i)+"題",s.comparable,s.ms===null?"—":ms(s.ms),cost(s.count,s.ms)]);
        rows.push(["混合",c.comparable,c.meanSavingsMs===null?"—":ms(c.meanSavingsMs),cost(c.breakEvenRequests,c.meanSavingsMs)]);
        table(area,["題型","可比組","每筆省下","推估回本"],rows);
        note(area,"每筆省下的時間 ＝ A 實測減 B 實測。混合按可比樣本平均，短、中、長題上限分別為 24、48、96 tokens。");
      }}
  ];
  for(const j of b.jobs){
    const {routes,selected}=j.decision,other=routes[1-selected];
    const who=lane(selected),alt=lane(1-selected);
    const cause={
      DRAIN:"B 預計在 "+ms(other.finishMs)+" 完成，再留 "+ms(b.guardMs)+" 緩衝會超過 "+ms(b.foregroundAtMs)+" 的模擬期限，所以停止接新單。",
      FOREGROUND:"已到 B 的模擬前景時段。即使排隊較久，新工作也留給 A，已接的工作繼續執行。",
      OVERRUN:alt+" 前一筆已超過估計時間但尚未收到回覆，暫時不再派給它。",
      UNAVAILABLE:alt+" 目前不能接單。",
    }[other.blocker]??(other.finishMs===routes[selected].finishMs?"預估完成時間相同，固定優先 A。":who+" 預計先完成，先為它保留這一筆的時間。");
    steps.push({id:"job-"+j.id,label:label(j.id)+" "+kind(j.jobId)+"題 → "+who,
      title:label(j.id)+" "+kind(j.jobId)+"題交給 "+who,
      why:cause+" 此刻 "+who+" 還有 "+routes[selected].pending+" 筆未結束。每個程序依接單順序處理。",
      render(area){
        note(area,"連續派工開始後 "+ms(j.atMs)+" · "+workloads[j.jobId].budget+" tokens 上限");
        const max=Math.max(...routes.map(r=>r.finishMs-j.atMs));
        const bars=routes.map((r,i)=>{
          const box=add(area,"div","j-card "+(i===selected?"picked":"muted-card"));
          const row=add(box,"div","row");
          add(row,"b",null,lane(i)+" · "+r.pending+" 筆未結束");
          add(row,"strong",null,names[r.blocker]??(selected===i?"接單":"候選"));
          note(box,"預排 "+ms(r.queueMs)+" ＋ 推論 "+ms(r.serviceMs)+" · 預計於 "+ms(r.finishMs)+" 完成");
          const bar=add(add(box,"div","j-bar"),"i",r.blocker?"failure":i?"far":"");
          bar.style.width=(100*(r.finishMs-j.atMs)/max)+"%";
          return bar;
        });
        add(area,"p","bp-forecast","B 的 5 次模擬可借時間中位數 "+ms(b.foregroundAtMs)+" · 交班緩衝 "+ms(b.guardMs));
        return p=>bars.forEach(bar=>bar.style.transform="scaleX("+Math.min(1,p*2.1)+")");
      }
    });
  }
  steps.push({id:"timeline",label:"入列與完成",title:"六筆實際排隊與推論時間",
    why:"從連續派工的零點重新播放。斜線表示等待，實色表示程序處理，虛線是 B 的模擬前景時刻。交班緩衝取自模擬歷史的中位數與最小值之差。"+handoff,
    render:area=>drawClock(area,b)});
  steps.push({id:"done",label:"查看六筆實際回覆",title:"六筆都已回覆，程序已關閉",
    why:"連續派工用時 "+ms(b.elapsedMs)+"，含兩邊載入、試跑、A/B 對照和清理在內全程 "+ms(record.totalMs)+"。選擇各筆查看原文。回覆格式正確仍須另外核對內容。"+handoff,
    render(area){
      const selector=add(area,"div");
      selector.id="bp-answers";
      const prompt=note(area,"");prompt.id="bp-input";
      const card=add(area,"div","j-paper"),status=add(card,"span"),raw=add(card,"p");
      raw.id="bp-raw";
      const timing=note(area,"");
      function show(j){
        Array.from(selector.children).forEach((el,i)=>el.setAttribute("aria-pressed",String(i===j.id)));
        prompt.textContent=workloads[j.jobId].prompt;
        status.textContent=lane(j.decision.selected)+" 的回覆 · "+j.answer.tokens+" tokens · "+"正常停止";
        raw.textContent=j.answer.text;
        timing.textContent="等候 "+ms(j.queueMs)+" · HTTP "+ms(j.answer.wallMs)+" · 入列至處理結束 "+ms(j.elapsedMs);
      }
      for(const j of b.jobs){
        const el=add(selector,"button",null,label(j.id)+" "+kind(j.jobId)+"題 · "+lane(j.decision.selected));
        el.type="button";el.onclick=()=>show(j);
      }
      show(b.jobs[0]);
    }});
  return steps;
}

function drawClock(area,b){
  const header=add(area,"div","row");
  const clock=add(header,"b","bp-stamp");
  add(header,"span","bp-forecast","B 的模擬前景時刻 "+ms(b.foregroundAtMs));
  const extent=Math.max(b.elapsedMs,b.foregroundAtMs);
  const pct=x=>Math.min(100,100*x/extent)+"%";
  const updates=b.jobs.map(j=>{
    const k=j.decision.selected;
    const line=add(area,"div","bp-line");
    add(line,"b",null,lane(k)+" "+label(j.id));
    const track=add(line,"div","bp-track");
    const status=add(line,"span");
    const begin=j.atMs+j.queueMs,end=Math.min(j.completedMs,j.atMs+j.elapsedMs);
    function segment(a,z,cls){
      const n=add(track,"i",cls);
      n.style.left=pct(a);
      return t=>n.style.width=pct(Math.max(0,Math.min(z,t)-a));
    }
    const paint=[segment(j.atMs,begin,"bp-queued"),segment(begin,end,"bp-slot"+k),segment(end,j.completedMs,"bp-ack")];
    add(track,"i","bp-fg").style.left=pct(b.foregroundAtMs);
    const cursor=add(track,"i","bp-now");
    return t=>{
      paint.forEach(f=>f(t));cursor.style.left=pct(t);
      const stage=t<j.atMs?"wait":t<begin?"queue":t<end?"run":t<j.completedMs?"ack":"done";
      if(line.dataset.status!==stage){
        line.dataset.status=stage;
        status.textContent={wait:"未派",queue:"排隊中",run:"推論中",ack:"待收件",done:"已完成"}[stage];
      }
    };
  });
  const legend=add(area,"div","bp-legend");
  for(const [i,text] of [["queued","排隊"],["slot0","A 處理"],["slot1","B 處理"],["ack","待收件"]]){
    const tag=add(legend,"span");add(tag,"i","bp-"+i);tag.append(text);
  }
  return p=>{
    const t=Math.min(b.elapsedMs,p*b.elapsedMs);
    clock.textContent=ms(t)+" / "+ms(b.elapsedMs);
    updates.forEach(f=>f(t));
  };
}


function inspect(list,record){
  list.replaceChildren();
  record.trials.forEach(t=>{
    const row=add(list,"li"),p=record.comparison.pairs[t.id];
    add(row,"b",null,label(t.id)+" · "+kind(t.jobId)+"題 · 順序 "+t.order.map(lane).join(" → "));
    add(row,"p",null,record.workloads[t.jobId].prompt);
    t.answers.forEach((a,i)=>{
      add(row,"p","muted",lane(i)+" 預估 "+ms(p.predictedMs[i])+" · 實測 "+ms(a.wallMs)+" · "+a.tokens+" tokens");
      add(row,"p",null,a.text);
    });
    add(row,"p",null,p.comparable?"預選 "+p.predictedWinner+" · 比最快方案多花 "+ms(p.regretMs):"兩邊輸出不同，排除比較。");
  });
}

export function mountBatch(root,recorded){
  const initial=batchSteps(recorded);
  root.innerHTML=template;
  const el=id=>root.querySelector("#bp-"+id);
  const scene=el("scene"),meter=el("meter"),list=el("list"),file=el("file");
  const reduced=window.matchMedia("(prefers-reduced-motion: reduce)");
  let steps,index,progress,paint,last,frame,version=0,playing=false;
  const done=()=>index===steps.length-1&&progress===1;
  function controls(){
    el("play").textContent=playing?"Ⅱ 暫停":done()?"▶ 再播":index||progress?"▶ 繼續":"▶ 播放";
    el("prev").disabled=index===0;
    el("next").disabled=index===steps.length-1;
    el("end").disabled=done();
  }
  function update(){
    paint?.(reduced.matches?1:progress);
    meter.children[index].style.setProperty("--p",progress);
  }
  function enter(i,complete=false){
    index=i;progress=complete?1:0;
    const step=steps[i];
    root.dataset.step=step.id;
    el("count").textContent=(i+1)+" / "+steps.length;
    el("title").textContent=step.title;
    el("why").textContent=step.why;
    scene.replaceChildren();
    paint=step.render(scene);
    steps.forEach((_,k)=>{
      const btn=list.children[k];
      if(k===i)btn.setAttribute("aria-current","step");
      else btn.removeAttribute("aria-current");
      meter.children[k].style.setProperty("--p",k<i?1:0);
    });
    update();controls();
  }
  function pause(){
    playing=false;
    cancelAnimationFrame(frame);
    controls();
  }
  function tick(now){
    if(!playing||!root.isConnected||root.closest("[hidden]")){pause();return}
    const delta=last===undefined?0:Math.min(100,Math.max(0,now-last));
    last=now;
    const ms=steps[index].id==="timeline"?12000:steps[index].id==="pairs"?8000:5200;
    progress=Math.min(1,progress+delta*Number(el("speed").value)/ms);
    update();
    if(done()){pause();return}
    if(progress===1)enter(index+1);
    frame=requestAnimationFrame(tick);
  }
  function play(){
    if(playing)return;
    if(progress===1)enter((index+1)%steps.length);
    last=undefined;playing=true;controls();
    frame=requestAnimationFrame(tick);
  }
  function jump(i){
    if(i<0||i>=steps.length)return;
    pause();enter(i,true);
  }
  function load(record,next,imported){
    steps=next;index=0;progress=0;pause();
    el("error").hidden=true;
    el("reset").hidden=!imported;
    el("source").textContent=imported?"本機匯入 · 批次 v1":"內建實測 · 批次 v1";
    list.replaceChildren();meter.replaceChildren();
    steps.forEach((s,i)=>{
      const btn=add(list,"button");
      btn.type="button";btn.dataset.go=s.id;
      add(btn,"span",null,String(i+1).padStart(2,"0"));
      btn.append(s.label);
      btn.onclick=()=>jump(i);
      add(meter,"i");
    });
    inspect(el("inspect").querySelector("ol"),record);
    enter(0);
  }
  el("play").onclick=()=>playing?pause():play();
  el("replay").onclick=()=>{pause();enter(0);play()};
  el("prev").onclick=()=>jump(index-1);
  el("next").onclick=()=>jump(index+1);
  el("end").onclick=()=>jump(steps.length-1);
  el("load").onclick=()=>file.click();
  el("reset").onclick=()=>{version++;load(recorded,initial,false);play()};
  file.onchange=async()=>{
    const selected=file.files[0];
    if(!selected)return;
    const ticket=++version;
    pause();file.value="";
    try{
      check(selected.size<=256*1024);
      const bytes=await selected.arrayBuffer();
      if(ticket!==version||!root.isConnected)return;
      const report=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
      load(report,batchSteps(report),true);
      if(!root.closest("[hidden]"))play();
    }catch{
      if(ticket!==version)return;
      el("error").hidden=false;
      el("error").textContent="匯入失敗，保留前一份紀錄。請選取 256 KiB 內且通過核對的 Rust 批次 v1 JSON。";
    }
  };
  load(recorded,initial,false);
  paint?.(1);
  return {play,pause};
}
