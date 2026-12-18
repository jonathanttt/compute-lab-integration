import {prepareNode} from "./net-controls.mjs";

const device={R:"路由器",P:"無線基地台",S:"交換器"};
const wire={wifi:"Wi-Fi",eth:"Ethernet",wan:"WAN"};
const ms=n=>Number(n.toFixed(2))+" ms";
const reasons={NO_PATH:"沒有可用路徑",DRAIN:"預留交班時間",FOREGROUND:"前景使用中"};
const status=(e,key)=>e[key+"Status"]+(e[key+"Token"]?" · #"+e[key+"Token"]:"");

// Use only the displayed frame. In particular, never reveal a future grant.
export function describePoint(state,cfg,context,id){
  const {race,job,mode}=context;
  const rows=[];
  const field=(k,v)=>rows.push([k,String(v)]);
  const host=state.nodes.find(n=>n.id===id),line=state.edges.find(l=>l.id===id);
  const uses=r=>line?r.edgeIds.includes(id):r.path.includes(id);
  const selected=mode?.report.modes.find(m=>m.id===mode.view);
  const via=race?race.routes.filter(uses).map(r=>r.origin).join("、"):
    (selected?.legs??job?.routes.filter(r=>r.id===job.selected)??[]).some(uses)?"選用路徑":"";
  const role=race?(via?via+" 的路線":"未參與爭用"):(via||"未經過");
  if(line){
    const e=cfg.edges.find(e=>e.id===id);
    field("端點",line.from+" ↔ "+line.to);
    field("狀態",!e.enabled||e.loss===100?"中斷":role);
    field("標稱頻寬",line.mbps+" Mbps");
    field("背景占用",(line.busy||0)+"%");
    field("可用頻寬",(!e.enabled||e.loss===100?0:Number(e.mbps.toFixed(3)))+" Mbps");
    field("基準 RTT",ms(e.rtt));
    field("線路 jitter",ms(e.jitter));
    field("丟包率",e.loss+"%");
    if(mode&&(line.from==="A"||line.to==="A"))field("額外 jitter",ms(mode.options.jitter));
    return {title:id+"　"+wire[e.kind],rows};
  }
  const adjacent=cfg.edges.filter(l=>l.from===id||l.to===id);
  const live=adjacent.filter(l=>l.enabled&&l.loss<100);
  if(!host){
    field("狀態",state.disabled.has(id)?"離線":role);
    field("可通行鏈路",live.length+" / "+adjacent.length);
    field("鄰接點",live.map(e=>e.from===id?e.to:e.from).join("、")||"無");
    if(live.length)field("線路 jitter",ms(Math.min(...live.map(e=>e.jitter)))+" – "+ms(Math.max(...live.map(e=>e.jitter))));
    return {title:id+"　"+device[id[0]],rows};
  }
  let title=id+"　"+(id==="A"?"來源主機":"運算主機");
  if(race&&["A","M","F"].includes(id)){
    const {event:e,capacity,demand,name}=race;
    title=id+"　"+(id==="F"?"共用 GPU":"排程器");
    field(name,"T+"+e.atMs+" ms");
    if(id==="F"){
      field("本次開放",capacity+" GiB");
      field("承諾 / 預約",e.promisedGiB+" / "+e.heldGiB+" GiB");
      field("核准啟動",e.acceptedGiB+" GiB");
      field("當前超額",Math.max(0,e.promisedGiB-capacity,e.acceptedGiB-capacity)+" GiB");
      field("A",status(e,"a"));field("M",status(e,"m"));
    }else{
      field("向 F 申請",demand+" GiB");
      field("目前狀態",status(e,id.toLowerCase()));
      field("F 有效預約",e.heldGiB+" / "+capacity+" GiB");
      field("傳送路線",race.routes.find(r=>r.origin===id).path.join(" → "));
    }
    return {title,rows};
  }
  const capacity=mode?Math.min(host.gib,mode.options.vram):host.gib;
  const route=job?.routes.find(r=>r.id===id);
  if(mode){
    const stop=prepareNode({...host,gib:capacity},{...state.requirements,gib:id==="A"?8:4}).blocked;
    const i=selected?.hosts.indexOf(id)??-1;
    field("本次角色",i>=0?(selected.id==="split"?"第 "+(i+1)+" 段":"執行推論"):id==="A"?"送出請求":"未選中");
    field("資源門檻",id==="A"&&stop==="顯存不足"?"本機顯存不足":stop??(capacity>=8?"可放完整模型":"僅能放半份"));
  }else if(race)field("本次角色","未參與爭用");
  else if(route){
    field("本筆狀態",reasons[route.blocker]??route.blocker??(job.selected===id?"已選中":"候選"));
    if(!route.blocker){
      field("排隊 / 運算",ms(route.queueMs)+" / "+ms(route.computeMs));
      field("預計回覆",ms(route.finishMs-job.atMs));
    }
  }
  field("可借顯存",capacity+" GiB");
  field("計算耗時係數","×"+host.factor);
  field("冷啟動",ms(host.coldMs));
  field("前景返回",host.untilMs===null?"未排定":"T+"+ms(host.untilMs));
  field("接入",live.map(e=>wire[e.kind]).join("、")||"無");
  field("電源 / 信任",(host.plugged?"插電":"電池")+" · "+(host.trusted?"已信任":"未信任"));
  return {title,rows};
}

export function mountMapInfo(read){
  const box=document.getElementById("map-box");
  const tip=document.createElement("div");
  tip.id="map-info";tip.hidden=true;tip.setAttribute("role","tooltip");box.append(tip);
  let target=null,point=null,touch=null;
  const find=el=>el?.closest?.("[data-node], [data-edge]");
  function hide(){
    target?.removeAttribute("aria-describedby");target=null;point=null;tip.hidden=true;
  }
  function place(){
    const rect=target.getBoundingClientRect(),w=tip.offsetWidth,h=tip.offsetHeight;
    const x=point?.x??rect.left+rect.width/2,y=point?.y??rect.top+rect.height/2;
    const right=x+20+w<innerWidth;
    const left=right?x+19:x-w-19;
    const top=left<0?(y+h+27<innerHeight?y+22:y-h-22):y-h*.36;
    tip.style.left=Math.max(7,Math.min(innerWidth-w-7,left))+"px";
    tip.style.top=Math.max(7,Math.min(innerHeight-h-7,top))+"px";
  }
  function update(){
    if(!target)return;
    if(!target.isConnected){hide();return}
    const data=read(target.dataset.node||target.dataset.edge);
    const head=document.createElement("strong");head.textContent=data.title;
    tip.replaceChildren(head);
    for(const [key,value] of data.rows){
      const row=document.createElement("div"),k=document.createElement("span"),v=document.createElement("b");
      k.textContent=key;v.textContent=value;row.append(k,v);tip.append(row);
    }
    tip.hidden=false;place();
  }
  function show(el,e){
    if(el!==target)hide();
    target=el;point=e?{x:e.clientX,y:e.clientY}:null;
    el.setAttribute("aria-describedby",tip.id);update();
  }
  box.addEventListener("pointerover",e=>{
    const el=find(e.target);
    if(el&&el!==target&&e.pointerType!=="touch")show(el,e);
  });
  box.addEventListener("pointerout",e=>{
    if(e.pointerType!=="touch"&&find(e.target)===target&&find(e.relatedTarget)!==target)hide();
  });
  box.addEventListener("focusin",e=>{const el=find(e.target);if(el&&!target)show(el)});
  box.addEventListener("focusout",e=>{if(find(e.target)===target)hide()});
  document.addEventListener("pointerdown",e=>{
    const el=find(e.target);
    touch=e.pointerType==="touch"&&el&&el!==target?el:null;
    if(!el)hide();
    else if(touch)show(el,e);
  },true);
  box.addEventListener("click",e=>{
    const el=find(e.target);
    if(!el)return;
    if(touch===el){touch=null;e.stopPropagation();e.preventDefault()}
    else if(!document.body.classList.contains("race-mode"))hide();
    else if(!target)show(el);
  },true);
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape")hide();
    if(e.target.dataset?.edge&&["Enter"," "].includes(e.key)){
      e.preventDefault();e.target.querySelector(".line-hit")?.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true}));
    }
  });
  document.addEventListener("scroll",hide,true);
  return {update,hide};
}
