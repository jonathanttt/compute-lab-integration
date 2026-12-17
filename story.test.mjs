import test from "node:test";
import assert from "node:assert/strict";
import {runLab,presets} from "./lab.mjs";
import {story} from "./story.mjs";

const order = ["inbox","replay","path","guard","place","split","deploy","warm","infer","verify","migrate","done"];
const ids = steps => steps.map(s => s.id);
const narrate = (settings,files) => Object.fromEntries(story(runLab(settings,files)).map(s => [s.id,s.text]));

test("the meeting request follows actual events and ends exactly once for every preset",()=>{
  for (const preset of Object.values(presets)) {
    const report = runLab(preset);
    const before = structuredClone(report);
    const steps = story(report);
    const e = report.execution;
    assert.deepEqual(report,before);
    assert.deepEqual(ids(steps),order.filter(id => ids(steps).includes(id)));
    assert.equal(steps.at(-1).id,"done");
    assert.equal(ids(steps).includes("warm"),e.events.includes("RESERVED"));
    assert.equal(ids(steps).includes("infer"),e.dispatched);
    assert.equal(ids(steps).includes("verify"),e.dispatched);
    assert.equal(ids(steps).includes("migrate"),e.verified);
    assert.match(steps[0].text,/會議紀錄/);
    for(const step of steps){
      assert.ok(step.title.length>=2 && step.title.length<=7);
      assert.ok(step.text.length>=35 && step.text.length<=100);
      assert.doesNotMatch(step.text,/NaN|undefined|null|Infinity/);
    }
  }
});

test("the split story resolves the stage ranges, gateway and skipped migration",()=>{
  const text = narrate(presets.split);
  assert.deepEqual(Object.keys(text),order);
  assert.match(text.place,/12 GiB.*16 GiB.*28 GiB.*20 GiB/);
  assert.match(text.split,/A 跑 4 層.*B 跑 16 層.*63.2 ms/);
  assert.match(text.deploy,/第 1–4 層.*第 5–20 層/);
  assert.match(text.infer,/先到 A.*交給 B/);
  assert.match(text.migrate,/略過整機搬移/);
  assert.match(text.done,/釋放.*一行待辦/);
  // Stage order is an output of the planner, not fixed to A as gateway.
  const reversed = runLab({requiredGiB:7,nearGiB:5,farGiB:2});
  const greeting = story(reversed).find(s=>s.id==="infer");
  const gateway = reversed.execution.stages[0].id === "near" ? "A" : "B";
  assert.ok(greeting.text.includes("先到 " + gateway));
});

test("jitter flips placement and a checkpoint estimate stays distinct from inference",()=>{
  const stable = narrate(presets.remote);
  const jitter = narrate(presets.jitter);
  assert.match(stable.place,/262 ms.*136 ms.*B/);
  assert.match(jitter.path,/有線 92.*Wi-Fi 27.*80 Mbps/);
  assert.match(jitter.place,/262 ms.*301 ms.*A/);
  assert.match(jitter.split,/省下/);
  assert.match(narrate(presets.migrate).migrate,/60 秒.*49 秒.*省 11 秒.*未搬移/);
});

test("no trace leaks or invented path comparisons with only one valid route",()=>{
  const trace={schema:"compute-lab.probes.v1",source:"lan",probes:Array.from({length:18},
    ()=>({ethernet:null,wifi:12,relay:null,private:"canary"}))};
  const text=narrate(presets.remote,{trace});
  assert.match(text.replay,/跳過雙路比較/);
  assert.match(text.path,/Wi-Fi.*12 ms/);
  assert.doesNotMatch(JSON.stringify(text),/canary/);
});

test("capacity, warmup and provider failures omit all unvisited stages",()=>{
  for(const settings of [presets.interrupted,presets.down,{foreground:true,net:"outage"}]){
    assert.deepEqual(ids(story(runLab(settings))),[...order.slice(0,5),"done"]);
  }
  for(const settings of [presets.warm,{providerFault:"offline"},{providerFault:"model"}]){
    const text = narrate(settings);
    assert.deepEqual(Object.keys(text),[...order.slice(0,8),"done"]);
    assert.match(text.done,/釋放.*沒有送出/);
  }
  for(const [providerFault,pattern] of [["wrong",/另一個節點/],["missing",/沒有標明/],["empty",/沒有可供/],["gone",/狀態衝突/]]){
    const text = narrate({providerFault});
    assert.deepEqual(Object.keys(text),[...order.slice(0,10),"done"]);
    assert.match(text.verify,pattern);
    assert.match(text.done,/未通過驗證.*釋放/);
  }
});
