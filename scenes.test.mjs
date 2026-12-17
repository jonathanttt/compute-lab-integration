import test from "node:test";
import assert from "node:assert/strict";
import {runLab,presets} from "./lab.mjs";
import {story} from "./story.mjs";
import {scene} from "./scenes.mjs";

test("only a checked response can be delivered or serialized",()=>{
  for(const providerFault of ["ok","wrong","missing","gone","empty","offline","model"]){
    const report=runLab({providerFault});
    const {execution:e}=report;
    assert.equal(e.response,providerFault==="ok"?"小安週五前交網路測試報告。":null);
    assert.equal(Boolean(e.response),e.verified);
    assert.match(e.prompt,/小安/);
    if(!e.verified)assert.ok(!JSON.stringify(report).includes("小安週五前交網路測試報告。"));
    if(providerFault==="gone")assert.doesNotMatch(scene("infer",report).html,/j-worker/);
  }
  for(const input of [presets.warm,presets.interrupted,presets.down]){
    assert.equal(runLab(input).execution.response,null);
  }
});

test("each reachable scene follows the same immutable job across presets and failures",()=>{
  for(const input of [...Object.values(presets),{nearGiB:8,farGiB:1,requiredGiB:9},
    {net:"relay"},{net:"outage",foreground:true},{providerFault:"empty"},
    {providerFault:"offline"},{providerFault:"model"},{providerFault:"missing"}]){
    const report=runLab(input), snapshot=structuredClone(report);
    const {execution:e}=report;
    for(const {id} of story(report)){
      const frame=scene(id,report);
      assert.equal(typeof frame.tick,"function");
      assert.doesNotMatch(frame.html,/NaN|undefined|Infinity|\[object Object\]/);
      if(id==="deploy"){
        for(const n of e.descriptor.nodes)assert.ok(frame.html.includes(n.deploy.machine==="far"?"主機 B":"主機 A"));
      }
      if(id==="infer")assert.ok(frame.html.includes(e.stages[0].id==="near"?"入口 · 近端 A":"入口 · 遠端 B"));
    }
    assert.deepEqual(report,snapshot);
  }
});

test("the default route names the cost of transferring intermediate data",()=>{
  const run=runLab();
  assert.match(scene("split",run).html,/31.2 ms.*32 ms.*63.2 ms/);
  assert.match(scene("infer",run).html,/32 ms/);
  assert.match(scene("migrate",run).html,/略過整機搬移/);
  const follow=runLab(presets.migrate);
  assert.match(scene("migrate",follow).html,/49 秒/);
});
