// Check the Rust v1 contract and recompute the placement before replaying it.
// This validates internal consistency, not the authenticity of an imported file.
function check(ok) {
  if(!ok)throw new Error("INVALID_CPU_REPORT");
}

function fields(value,keys) {
  check(value && typeof value==="object" && !Array.isArray(value));
  const names=keys.split(" ");
  check(Object.keys(value).length===names.length && names.every(k=>Object.hasOwn(value,k)));
}

const duration=x=>Number.isFinite(x) && x>=0;
const close=(x,y)=>duration(x) && Number.isFinite(y) && Math.abs(x-y)<=Number.EPSILON*8*Math.max(1,y);
const content=x=>typeof x==="string" && x.length<=65536 && x.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(x);

function validate(record) {
  fields(record,"schema mode backend hosts prompt modelSha256 budget workers selected completion released totalMs");
  check(record.schema==="compute-lab.rust.cpu.v1" && record.mode==="llama.cpp-loopback" &&
    record.backend==="cpu" && record.hosts===1 && record.budget===64 && record.released===true);
  check(content(record.prompt) && new TextEncoder().encode(record.prompt).length<=1536);
  check(typeof record.modelSha256==="string" && /^[a-f0-9]{64}$/i.test(record.modelSha256));
  const {workers,budget,completion:c,totalMs}=record;
  check(duration(totalMs) && Array.isArray(workers) && workers.length===2);
  let elapsed=0;
  for(const [i,w] of workers.entries()) {
    fields(w,"id threads loadMs healthMs p95Ms jitterMs misses calibrationTokens calibrationMs decodeMs estimatedMs");
    check(w.id===["A","B"][i] && w.threads===[2,6][i] && duration(w.loadMs) && w.loadMs<=totalMs);
    check(Array.isArray(w.healthMs) && w.healthMs.length===8);
    const good=w.healthMs.filter(x=>x!==null).sort((a,b)=>a-b);
    check(good.every(duration) && good.length>=7 && w.misses===8-good.length);
    // With seven or eight successes nearest-rank P95 is the slowest response.
    const p95=good.at(-1),jitter=p95-good[Math.floor((good.length-1)/2)];
    check(close(w.p95Ms,p95) && close(w.jitterMs,jitter));
    const n=w.calibrationTokens;
    check(Number.isSafeInteger(n) && n>=2 && n<=16 && duration(w.calibrationMs) &&
      w.calibrationMs>0 && w.calibrationMs<=totalMs && duration(w.decodeMs) && w.decodeMs>0);
    check(close(w.estimatedMs,w.calibrationMs+(budget-n)*(w.decodeMs/(n-1))+jitter));
    elapsed+=w.loadMs+good.reduce((sum,x)=>sum+x,0)+w.calibrationMs;
  }
  check(record.selected===(workers[0].estimatedMs<=workers[1].estimatedMs?"A":"B"));
  fields(c,"text tokens wallMs promptMs decodeMs finish");
  check(content(c.text) && Number.isSafeInteger(c.tokens) && c.tokens>0 && c.tokens<=budget &&
    duration(c.wallMs) && c.wallMs>0 && c.wallMs<=totalMs && duration(c.promptMs) &&
    duration(c.decodeMs) && c.finish==="stop");
  // Rust runs both loads, all probes, the calibrations and final chat serially.
  check(elapsed+c.wallMs<=totalMs+0.001);
}

const ms=n=>n>0 && n<0.001?"<0.001 ms":Number(n.toFixed(3))+" ms";

export function runtimeSteps(record) {
  validate(record);
  const {workers,selected,completion:c}=record;
  const chosen=workers.find(w=>w.id===selected);
  const worker=w=>w.id+" · "+w.threads+" 執行緒";
  const gap=Math.abs(workers[0].estimatedMs-workers[1].estimatedMs);
  return [
    {id:"task",label:"接收請求",title:"Rust 收到一筆任務",caption:"輸入原文",text:record.prompt,
      chips:["1 台電腦","CPU 推論","上限 64 tokens"],
      why:"先讀取原始請求，限定最多生成 64 個 token。後面會用這個上限估算兩個程序各自需要多久。"},
    {id:"load",label:"啟動服務",title:"同一台電腦，兩個 llama-server",
      rows:workers.map(w=>({name:worker(w),value:w.loadMs,detail:"啟動 "+ms(w.loadMs)})),
      note:"同一份 GGUF · SHA-256 "+record.modelSha256.slice(0,16)+"…",
      why:"兩個程序各自載入完整模型，分別用 2 條與 6 條 CPU 執行緒。先啟動兩邊，才能量出這台電腦上哪個設定更快。"},
    {id:"probe",label:"量測延遲",title:"各送出 8 次本機健康檢查",
      rows:workers.map(w=>({name:w.id+" · P95 "+ms(w.p95Ms),samples:w.healthMs,
        detail:"抖動 "+ms(w.jitterMs)+" · 失敗 "+w.misses+" 次"})),
      note:"每格為一次 HTTP 檢查，橘色代表失敗。無法用它推算網路丟包率。",
      why:"Rust 透過本機回環檢查兩個服務。每個服務最多容許一次失敗，並用成功樣本的 P95 減去中位數，估計延遲抖動。"},
    {id:"calibrate",label:"試跑校準",title:"各生成一小段，量出解碼速度",
      rows:workers.map(w=>({name:w.id+" · "+w.calibrationTokens+" tokens · "+ms(w.calibrationMs),
        value:w.decodeMs/(w.calibrationTokens-1),detail:ms(w.decodeMs/(w.calibrationTokens-1))+" / token"})),
      note:"色條表示首個 token 之後，平均再生成一個 token 所需時間。",
      why:"兩個程序輪流回答同一道數數題，避免同時搶用 CPU。第一個 token 在處理輸入時產生，用解碼時間除以剩餘 token 數即可估算平均耗時。"},
    {id:"choose",label:"選擇程序",title:"把整筆任務交給 "+selected,
      rows:workers.map(w=>({name:worker(w),value:w.estimatedMs,chosen:w===chosen,detail:"預估 "+ms(w.estimatedMs)})),
      note:gap?"以 64 tokens 估算，"+selected+" 預計快 "+ms(gap)+"。":"預估時間相同，依候選順序選 A。",
      why:"試跑耗時加上剩餘 token 的預估解碼時間，再加上延遲抖動。兩邊都已啟動，直接選預估時間較短的程序。"},
    {id:"infer",label:"執行推論",title:"Rust 把原文送給 llama.cpp",destination:worker(chosen),
      chips:["處理輸入 "+ms(c.promptMs),"解碼 "+ms(c.decodeMs),"HTTP 往返 "+ms(c.wallMs)],
      note:"傳輸動畫僅示意請求與回覆的方向。",
      why:"剛才按 64 個 token 預估 "+ms(chosen.estimatedMs)+"，這次實際生成 "+c.tokens+" 個。正式請求的 HTTP 耗時包含處理輸入、解碼與通訊開銷。"},
    {id:"verify",label:"檢查回覆",title:"生成結束，檢查回覆格式",caption:"生成原文 · 逐字動畫示意",text:c.text,
      chips:["finish = "+c.finish,c.tokens+" / 64 tokens","回覆非空"],
      why:"核對停止原因、生成數量與文字內容是否為空。64 是上限，模型可以提早結束。格式通過後，內容是否正確仍需對照原始請求。"},
    {id:"done",label:"釋放資源",title:"推論完成，兩個程序已結束",caption:"程序 "+selected+" 的實際回覆",text:c.text,
      chips:[c.tokens+" tokens","正式請求 "+ms(c.wallMs),"全程 "+ms(record.totalMs)],
      why:"Rust 保留結果並關閉兩個服務。全程還包含模型雜湊計算、啟動、探測、試跑與清理。想了解模型已載入時的速度，可看正式請求耗時。"}
  ];
}

// Only this literal template uses HTML. Report strings are always text nodes.
const template=`<style>
  .rp-player{--jade:#6ce8c5;--sky:#a3cbff;--dim:#bdd8de;overflow-wrap:anywhere}
  .rp-tools{margin:8px 0 12px;gap:8px}
  .rp-tools button{font-size:13px;padding:7px 10px}
  #rp-source{font-weight:650;color:var(--accent)}
  #rp-error{color:var(--orange);margin-bottom:12px}
  .rp-grid{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(0,1fr);gap:16px}
  #rp-title{font-size:clamp(23px,2.6vw,30px);margin:5px 0}
  #rp-scene{display:flex;flex-direction:column;justify-content:center;gap:13px;min-height:245px;flex:1}
  #rp-scene .j-message{white-space:pre-wrap;max-height:8em;overflow:auto}
  #rp-scene .j-bar{margin-top:9px;height:10px}
  #rp-scene .j-card strong{color:var(--sky)}
  #rp-scene .picked strong{color:var(--jade)}
  #rp-scene .j-card .row{gap:4px}
  .rp-probes{display:flex;align-items:flex-end;gap:5px;height:42px;margin-top:7px;border-bottom:1px solid #ffffff25}
  .rp-probes i{flex:1;border-radius:4px 4px 0 0;background:var(--jade);transform-origin:bottom}
  .rp-probes i.miss{background:#ffc28e}
  .rp-wire{flex:1;min-width:45px;text-align:center}
  .rp-wire .j-track{margin:10px 0 22px}
  #rp-scene .j-flow{gap:10px}
  #rp-scene .j-flow b{display:block;margin-top:4px;color:var(--jade)}
  #rp-why{min-height:105px;font-size:15px}
  #rp-steps{padding:0;margin:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;list-style:none}
  #rp-steps button{display:flex;align-items:center;gap:8px;text-align:left;padding:8px 10px;color:var(--muted);background:#f4f7f8;width:100%;border:1px solid transparent;font-size:14px}
  #rp-steps span{font:12px ui-monospace,monospace}
  #rp-steps button:hover{border-color:#81c0ab}
  #rp-steps button[aria-current]{background:var(--accent);color:#fff}
  #rp-meter{display:flex;gap:4px;margin:15px 0}
  #rp-meter i{flex:1;height:4px;background:#ffffff24;border-radius:4px;overflow:hidden}
  #rp-meter i:before{content:"";display:block;height:100%;background:var(--jade);transform-origin:left;transform:scaleX(var(--progress,0))}
  #rp-play,#rp-play:hover{background:#a5f4db;color:#10343f;min-width:74px}
  #rp-speed{width:auto;color-scheme:dark;background:#224652;color:white;font-size:13px;border-color:#ffffff4d;padding:8px 7px}
  @media(max-width:880px){
    .rp-grid{grid-template-columns:minmax(0,1fr);gap:10px}
    #rp-steps{grid-template-columns:repeat(4,minmax(0,1fr))}
    #rp-why{min-height:0}
  }
  @media(max-width:640px){
    #rp-steps{grid-template-columns:repeat(2,minmax(0,1fr))}
    #rp-steps button,#rp-speed{font-size:12px;gap:5px;padding:7px}
    #rp-why{font-size:14px;padding:10px}
    #rp-play{min-width:58px}
    #rp-scene{gap:9px;min-height:225px}
    .rp-tools{font-size:14px}
  }
</style>
<div class="rp-player">
  <div class="row rp-tools">
    <div><span id="rp-source"></span>　<small>動畫已放慢，時間數字取自報告。</small></div>
    <div class="row">
      <button type="button" id="rp-reset" hidden>回到內建紀錄</button>
      <input type="file" id="rp-file" accept=".json,application/json" aria-label="選取本機 Rust 報告" hidden>
      <button type="button" id="rp-load">匯入 Rust 報告 JSON</button>
    </div>
  </div>
  <p id="rp-error" role="alert" hidden></p>
  <div class="rp-grid">
    <section class="j-stage">
      <div class="j-header"><span>Rust × llama.cpp　/　CPU 實測回放</span><span id="rp-position"></span></div>
      <h2 id="rp-title"></h2>
      <div id="rp-scene"></div>
      <div id="rp-meter" aria-hidden="true"></div>
      <div class="j-controls">
        <div>
          <button id="rp-play" type="button">▶ 播放</button>
          <button id="rp-replay" type="button">↻ 重播</button>
          <select id="rp-speed" aria-label="實測回放速度"><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option></select>
        </div>
        <div><button id="rp-prev" type="button">上一步</button><button id="rp-next" type="button">下一步</button><button id="rp-end" type="button">看結果</button></div>
      </div>
    </section>
    <section class="panel j-why">
      <div class="row"><h2>為什麼這樣做？</h2><small>單機 CPU</small></div>
      <p class="tip" id="rp-why" aria-live="polite"></p>
      <div class="row"><b>執行步驟</b><small>點任一步暫停細看</small></div>
      <ol id="rp-steps"></ol>
      <small>此頁只回放紀錄。匯入的內容留在本分頁，不會上傳或啟動推論。</small>
    </section>
  </div>
</div>`;

function add(parent,tag,className,text) {
  const node=document.createElement(tag);
  if(className)node.className=className;
  if(text!==undefined)node.textContent=text;
  parent.append(node);
  return node;
}

function drawScene(area,step) {
  area.replaceChildren();
  const updates=[];
  if(step.text) {
    const paper=add(area,"div","j-paper");
    add(paper,"span",null,step.caption);
    const message=add(paper,"p","j-message",step.text);
    if(step.id!=="done" && step.text.length<512) {
      const letters=Array.from(step.text);
      let last=letters.length;
      updates.push(p=>{
        const count=Math.min(letters.length,Math.floor(letters.length*p*2.3)+1);
        if(count!==last)message.textContent=letters.slice(0,count).join("");
        last=count;
      });
    }
  } else if(step.rows) {
    const max=Math.max(0.001,...step.rows.flatMap(r=>r.samples??[r.value]));
    for(const r of step.rows) {
      const box=add(area,"div",r.chosen?"j-card picked":"j-card");
      const label=add(box,"div","row");
      add(label,"b",null,r.name);
      add(label,"strong",null,r.detail);
      if(r.samples) {
        const probes=add(box,"div","rp-probes");
        r.samples.forEach((n,k)=>{
          const bar=add(probes,"i",n===null?"miss":"");
          bar.title="第 "+(k+1)+" 次 · "+(n===null?"檢查失敗":ms(n));
          bar.style.height=(n===null?15:Math.max(5,100*n/max))+"%";
          updates.push(p=>bar.style.transform="scaleY("+Math.min(1,Math.max(0,p*13-k))+")");
        });
      } else {
        const bar=add(add(box,"div","j-bar"),"i",r.chosen?"":"far");
        bar.style.width=(100*r.value/max)+"%";
        updates.push(p=>bar.style.transform="scaleX("+Math.min(1,p*1.8)+")");
      }
    }
  } else {
    const flow=add(area,"div","j-flow");
    add(flow,"div","j-card","Rust");
    const wire=add(flow,"div","rp-wire");
    const direction=add(wire,"small","j-note");
    const dot=add(add(wire,"div","j-track"),"i");
    add(add(flow,"div","j-card","llama.cpp"),"b",null,step.destination);
    updates.push(p=>{
      const pct=Math.min(1,p*3,(1-p)*3);
      dot.style.left=(100*pct)+"%";
      const phase=p<1/3?"請求 →":p<2/3?"生成":"← 回覆";
      if(direction.textContent!==phase)direction.textContent=phase;
    });
  }
  if(step.chips) {
    const chips=add(area,"div","j-chips");
    for(const text of step.chips)add(chips,"span",null,text);
  }
  if(step.note)add(area,"p","j-note",step.note);
  return progress=>updates.forEach(update=>update(progress));
}

export function mountRuntime(root,recorded) {
  const sample=runtimeSteps(recorded);
  root.innerHTML=template;
  const el=id=>root.querySelector("#rp-"+id);
  const meter=el("meter"),list=el("steps"),file=el("file");
  const reduced=window.matchMedia("(prefers-reduced-motion: reduce)");
  let steps,index=0,progress=0,update,frame,lastTime,playing=false,revision=0;
  const done=()=>index===steps.length-1 && progress===1;

  function controls() {
    el("play").textContent=playing?"Ⅱ 暫停":done()?"▶ 再播":index||progress?"▶ 繼續":"▶ 播放";
    el("prev").disabled=index===0;
    el("next").disabled=index===steps.length-1;
    el("end").disabled=done();
  }
  function paint() {
    update(reduced.matches?1:progress);
    meter.children[index].style.setProperty("--progress",String(progress));
  }
  function enter(i,complete=false) {
    index=i;
    progress=complete?1:0;
    const step=steps[i];
    root.dataset.step=step.id;
    el("position").textContent=(i+1)+" / "+steps.length;
    el("title").textContent=step.title;
    el("why").textContent=step.why;
    update=drawScene(el("scene"),step);
    steps.forEach((s,k)=>{
      const button=list.children[k].firstElementChild;
      if(k===i)button.setAttribute("aria-current","step");
      else button.removeAttribute("aria-current");
      meter.children[k].style.setProperty("--progress",k<i?"1":"0");
    });
    paint();
    controls();
  }
  function pause() {
    playing=false;
    cancelAnimationFrame(frame);
    controls();
  }
  function tick(now) {
    if(!playing || !root.isConnected){pause();return}
    const delta=lastTime===undefined?0:Math.max(0,Math.min(now-lastTime,100));
    lastTime=now;
    progress=Math.min(1,progress+delta*Number(el("speed").value)/5500);
    paint();
    if(done()){pause();return}
    if(progress===1)enter(index+1);
    frame=requestAnimationFrame(tick);
  }
  function play() {
    if(playing)return;
    if(progress===1)enter((index+1)%steps.length);
    playing=true;
    lastTime=undefined;
    controls();
    frame=requestAnimationFrame(tick);
  }
  function jump(i) {
    pause();
    enter(i,true);
  }
  function load(data,imported) {
    steps=data;
    pause();
    el("error").hidden=true;
    el("reset").hidden=!imported;
    el("source").textContent=imported?"本機匯入 · Rust v1":"內建實測 · Rust v1";
    list.replaceChildren();
    meter.replaceChildren();
    steps.forEach((s,i)=>{
      const button=add(add(list,"li"),"button");
      button.type="button";
      button.dataset.go=s.id;
      add(button,"span",null,String(i+1).padStart(2,"0"));
      button.append(s.label);
      button.onclick=()=>jump(i);
      add(meter,"i");
    });
    enter(0);
  }
  el("play").onclick=()=>playing?pause():play();
  el("replay").onclick=()=>{pause();enter(0);play()};
  el("prev").onclick=()=>jump(index-1);
  el("next").onclick=()=>jump(index+1);
  el("end").onclick=()=>jump(steps.length-1);
  el("load").onclick=()=>file.click();
  el("reset").onclick=()=>{revision++;load(sample,false);play()};
  file.onchange=async()=>{
    const selected=file.files[0];
    if(!selected)return;
    file.value="";
    pause();
    const request=++revision;
    try {
      check(selected.size<=256*1024);
      const bytes=await selected.arrayBuffer();
      if(request!==revision)return;
      const json=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
      load(runtimeSteps(JSON.parse(json)),true);
      if(!root.closest("[hidden]"))play();
    } catch {
      if(request!==revision)return;
      el("error").textContent="無法匯入。請選取 256 KiB 以內、完整成功的 Rust CPU v1 報告。目前保留上一份紀錄。";
      el("error").hidden=false;
    }
  };
  load(sample,false);
  update(1); // Show the complete prompt while waiting for the host to activate playback.
  return {play,pause};
}
