import {nodeDefaults,prepareNode,prepareEdge} from "./net-controls.mjs";
import {simulate} from "./net-sim.mjs";

// Synthetic coordinates. Only infrastructure vertices can forward packets.
export const positions={
  A:[60,65],B:[60,182],C:[60,304],D:[60,421],
  S1:[221,123],P1:[221,362],R1:[352,123],R3:[470,337],
  R2:[588,123],S2:[719,123],P2:[719,362],
  E:[880,65],F:[880,182],G:[880,304],H:[880,421]
};
export const devices={S:"交換器",P:"無線 AP",R:"路由器"};
export const scenarios={
  normal:["跨區借 GPU","A 收到一批工作。近端 B 在暖機，遠端 E 已就緒。哪台能先交付？"],
  traffic:["主幹塞車","R1 到 R2 的主線有 98% 頻寬被占用，觀察經過 R3 的備援路徑。"],
  wireless:["Wi-Fi 干擾","左側 C、D 走 Wi-Fi，右側有線主機暫停借用。觀察重送與選機。"],
  return:["前景搶回","E 即將回到前景。留給 E 收尾的時間是否足夠？"],
  cut:["跨區斷線","R2 離線。右側主機仍可運算，但 A 送不到。"],
  budget:["借用限制","不同主機受到顯存、時段、電量、信任或 SSD 寫入額度限制。"]
};
export function newEdge(id,from,to,kind="eth"){
 const [rtt,jitter,loss,mbps]=kind==="wifi"?[9,5,0.5,160]:kind==="wan"?[22,4,0.1,200]:[1,0.2,0,1000];
 return {id,from,to,kind,rtt,jitter,loss,mbps,busy:0,enabled:true};
}
export function setup(key="normal"){
  const nodes=Array.from("ABCDEFGH",(id,i)=>({...nodeDefaults(id),factor:[1.6,0.8,0.75,1.15,0.28,0.46,0.5,0.32][i],
    gib:[6,12,10,16,24,16,16,12][i],coldMs:[0,340,160,0,0,100,30,0][i]}));
  const edges=[
    ["A","S1"],["B","S1"],["B","P1","wifi"],["C","P1","wifi"],["D","P1","wifi"],
    ["P1","S1"],["S1","R1"],["R1","R2","wan"],["R1","R3","wan"],["R3","R2","wan"],
    ["R2","S2"],["S2","E"],["S2","F"],["S2","P2"],["P2","G","wifi"],["P2","H","wifi"],["S2","G"]
  ].map(([from,to,kind],i)=>newEdge("L"+(i+1),from,to,kind));
  const disabled=new Set();
  const requirements={gib:8,wh:0.2,writeMiB:16,utcHour:6};
  const state={nodes,edges,disabled,requirements,origin:"A",seed:42,count:8,interval:70,mb:1,replyMb:0.04,work:"mixed",next:18};
  if(key==="traffic")edges[7].busy=98;
  if(key==="wireless"){
    for(const e of edges)if(e.kind==="wifi")Object.assign(e,{loss:6,jitter:22,busy:55});
    nodes[4].online=nodes[5].online=nodes[6].online=false;
    nodes[2].coldMs=0;nodes[2].factor=0.25;
  }
  if(key==="return")nodes[4].untilMs=600;
  if(key==="cut")disabled.add("R2");
  if(key==="budget"){
    nodes[1].trusted=false;nodes[2].plugged=false;nodes[3].wh=0.05;
    Object.assign(nodes[4],{utcOffset:-5,startHour:9,endHour:17});
    nodes[5].writeMiB=4;nodes[6].untilMs=0;
  }
  return state;
}
export function configuration(state){
  const {nodes,edges,requirements,disabled,seed,origin,work,count,interval,mb,replyMb}=state;
  const tasks=Array.from({length:count},(_,i)=>{
    const kind=work==="mixed"?["long","short","medium","short"][i%4]:work;
    return {kind,atMs:i*interval,baseMs:{short:210,medium:520,long:1200}[kind],mb,replyMb};
  });
  return {nodes:nodes.map(n=>prepareNode(n,requirements)),edges:edges.map(e=>({...prepareEdge(e),
    enabled:e.enabled&&!disabled.has(e.from)&&!disabled.has(e.to)})),seed,origin,tasks};
}
export function replay(state){return simulate(configuration(state))}
