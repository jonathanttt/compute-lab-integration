import {story} from "./story.mjs";
import {scene} from "./scenes.mjs";

const origins={
  replay:[1,"延遲回放"],path:[4,"多網卡切換"],guard:[2,"桌機借用"],
  place:[5,"整機選擇"],split:[3,"模型分層"],deploy:[7,"Dora 部署"],
  warm:[3,"共同預約"],infer:[8,"推論請求"],verify:[8,"回應驗證"],migrate:[6,"工作遷移"]
};
const scripts={
  split:"一台 GPU 放不下 20 GiB。看 A 和 B 如何分工，最後交付一行待辦。",
  remote:"模型縮到 10 GiB。近端要排隊 180 ms，把整份工作傳到遠端會更快嗎？",
  jitter:"仍用 10 GiB 模型。讓有線連線偶爾變慢，觀察選路後，原本空閒的 B 還值得用嗎？",
  interrupted:"A 的使用者回來工作，B 只剩 16 GiB。這筆 20 GiB 的請求還能送出嗎？",
  down:"所有遠端路徑都失效，試試只靠近端 A 的 12 GiB 能做到哪一步。",
  warm:"配置已經排好，最後一段卻沒有就緒。看看其他主機的預約會怎麼處理。",
  mismatch:"指定 A 當服務入口，收到的回應卻來自 B。只看 HTTP 成功就能交付嗎？",
  migrate:"先完成這一筆，再比較後續批次留在原機、換機重算和搬移進度需要的時間。"
};

const number=i=>String(i).padStart(2,"0");

export function createJourney(root, names) {
  root.innerHTML=`<p id="j-brief"></p><div id="j-grid">
    <section class="j-stage">
      <div class="j-header"><span>會議待辦　/　決策模擬</span><span id="j-position"></span></div>
      <h2 id="j-title"></h2>
      <div id="j-scene"></div>
      <div id="j-meter" aria-hidden="true"></div>
      <div class="j-controls">
        <div>
          <button id="j-play" type="button">暫停</button>
          <button id="j-replay" type="button">↻ 重播</button>
          <select id="j-speed" aria-label="播放速度"><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option></select>
        </div>
        <div><button id="j-prev" type="button">上一步</button><button id="j-next" type="button">下一步</button><button id="j-end" type="button">看結果</button></div>
      </div>
    </section>
    <section class="panel j-why">
      <div class="row"><h2>為什麼這樣做？</h2><a id="j-origin"></a></div>
      <p id="j-text" aria-live="polite"></p>
      <div class="row"><b>任務流程</b><small>點任一步暫停細看</small></div>
      <ol id="j-steps"></ol>
    </section>
  </div>`;
  const el=id=>root.querySelector("#j-"+id);
  const area=el("scene"), play=el("play"), list=el("steps"), meter=el("meter"), origin=el("origin");
  const reduced=window.matchMedia("(prefers-reduced-motion: reduce)");
  let result, steps=[], index=0, running=false, raf, lastTime, active, elapsed=0, duration=1;
  const finished=()=>index===steps.length-1 && elapsed>=duration;

  function controls(){
    play.textContent=running?"Ⅱ 暫停":finished()?"▶ 再播":"▶ 繼續";
    el("prev").disabled=index===0;
    el("next").disabled=index===steps.length-1;
    el("end").disabled=finished();
    el("replay").hidden=finished();
  }
  function draw(){
    const p=elapsed/duration;
    active.tick(area,p);
    meter.children[index].style.setProperty("--progress",String(p));
  }
  function enter(i,completed=false){
    index=i;
    const {id,title,text}=steps[i];
    const module=origins[id];
    active=scene(id,result);
    duration=Math.max(3900,Math.min(7400,1000+text.length*78));
    elapsed=completed?duration:0;
    const status=result.execution;
    const failed=(id==="done"&&!status.verified)||(id==="verify"&&!status.verified)||(id==="warm"&&!status.ready);
    root.dataset.step=id;
    root.dataset.failed=String(failed);
    area.innerHTML=active.html;
    el("position").textContent="步驟 "+number(i+1)+" / "+number(steps.length);
    el("title").textContent=title;
    el("text").textContent=text;
    origin.hidden=!module;
    if(module){
      const [n,name]=module;
      origin.href="../"+names[n-1]+"/";
      origin.textContent="實驗 "+number(n)+" · "+name+" ↗";
    }else{
      origin.removeAttribute("href");origin.textContent="";
    }
    [...list.children].forEach((li,k)=>{
      const button=li.firstElementChild;
      if(k===i)button.setAttribute("aria-current","step");
      else button.removeAttribute("aria-current");
      button.classList.toggle("j-past",k<i);
      meter.children[k].style.setProperty("--progress",k<i?"1":"0");
    });
    controls();
    draw();
  }
  function pause(){
    running=false;
    cancelAnimationFrame(raf);
    controls();
  }
  function animate(now){
    if(!root.isConnected||!running){pause();return}
    if(lastTime!=null)elapsed=Math.min(duration,elapsed+Math.min(now-lastTime,100)*Number(el("speed").value));
    lastTime=now;
    draw();
    if(elapsed>=duration){
      if(finished()){pause();return}
      enter(index+1);
    }
    raf=requestAnimationFrame(animate);
  }
  function resume(){
    if(!steps.length||running)return;
    if(elapsed>=duration)enter((index+1)%steps.length);
    running=true;lastTime=null;controls();
    raf=requestAnimationFrame(animate);
  }
  function jump(i){
    if(i<0||i>=steps.length)return;
    pause();enter(i,true);
  }
  play.onclick=()=>running?pause():resume();
  el("prev").onclick=()=>jump(index-1);
  el("next").onclick=()=>jump(index+1);
  el("end").onclick=()=>jump(steps.length-1);
  el("replay").onclick=()=>{pause();enter(0);resume()};

  return {
    pause,
    block(message){
      pause();steps=[];result=null;
      el("brief").textContent=message;
      el("grid").hidden=true;
      list.replaceChildren();area.replaceChildren();el("text").textContent="";
      delete root.dataset.step;
    },
    show(run,scenario){
      pause();
      result=run;steps=story(result);
      el("grid").hidden=false;
      el("brief").textContent=scripts[scenario]??"依下方自訂條件回放。匯入的主機與網路資料只作為模擬輸入。";
      list.replaceChildren();meter.replaceChildren();
      for(const [i,s] of steps.entries()){
        const li=document.createElement("li");
        const b=document.createElement("button");
        b.type="button";b.dataset.go=s.id;
        b.innerHTML="<span>"+number(i+1)+"</span>";
        b.append(s.title);
        b.onclick=()=>jump(i);
        li.append(b);list.append(li);
        meter.append(document.createElement("i"));
      }
      if(reduced.matches)jump(steps.length-1);
      else{enter(0);resume()}
    }
  };
}
