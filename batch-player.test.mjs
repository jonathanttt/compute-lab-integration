import test from "node:test";
import assert from "node:assert/strict";
import {batchSteps,batchSavings,validateBatch} from "./batch-player.mjs";
import {batchSample} from "./batch-sample.mjs";

function invalid(change){
  const input=structuredClone(batchSample);
  change(input);
  assert.throws(()=>validateBatch(input),/INVALID_BATCH/);
}

test("real Rust run drives all six dispatches and the measured queue timeline",()=>{
  const original=structuredClone(batchSample);
  const steps=batchSteps(batchSample);
  assert.deepEqual(steps.map(s=>s.id),[
    "warm","pairs","cost","job-0","job-1","job-2","job-3","job-4","job-5","timeline","done"
  ]);
  for(const j of batchSample.burst.jobs){
    assert.ok(steps[3+j.id].title.endsWith("AB"[j.decision.selected]));
  }
  assert.deepEqual(batchSample,original);
});

test("A/B score, model timings and worker order must agree",()=>{
  for(const change of [
    r=>r.trials[1].answers[0].wallMs++,
    r=>r.trials[3].order=r.trials[0].order,
    r=>r.trials[0].answers[1].text+="！",
    r=>r.comparison.wrong++,
    r=>r.comparison.pairs[1].predictedMs[0]++,
    r=>r.comparison.pairs[1].regretMs++,
    r=>r.comparison.extraSetupMs++,
    r=>r.comparison.breakEvenRequests++,
    r=>r.profiles[0].healthMs.fill(null),
    r=>r.profiles[1].calibrationMs++,
    r=>r.profiles[1].jitterMs++
  ])invalid(change);
});

test("two matching incomplete answers are never a successful benchmark",()=>{
  invalid(r=>r.trials[2].answers.forEach(a=>a.text="1, 2, 3"));
  invalid(r=>r.trials[2].answers.forEach(a=>a.finish="length"));
  invalid(r=>r.burst.jobs[0].answer.text="小安週五前交報告。");
  invalid(r=>r.burst.jobs[2].answer.text="1, 2, 3, 4, 5, 6, 7, 8, 9, 9");
  invalid(r=>r.burst.jobs[4].answer.text="1, 2, 3");
});

test("queue, forecast, policy decision and completion checks reject inconsistent reports",()=>{
  for(const change of [
    r=>r.mode="simulation",
    r=>r.modelPath="local-only",
    r=>r.released=false,
    r=>r.totalMs=1,
    r=>r.burst.historyMs.pop(),
    r=>r.burst.foregroundAtMs++,
    r=>r.burst.guardMs++,
    r=>r.burst.jobs[3].queueMs=-1,
    r=>r.burst.jobs[2].completedMs=0,
    r=>r.burst.jobs[0].decision.selected=1-r.burst.jobs[0].decision.selected,
    r=>r.burst.jobs[2].decision.routes[0].pending++,
    r=>r.burst.jobs[5].decision.routes[1].blocker=null,
    r=>r.burst.jobs[1].decision.routes[0].finishMs++,
    r=>r.burst.jobs.pop(),
  ])invalid(change);
});

test("per-kind projections exclude incomparable pairs and require savings strictly above setup",()=>{
  const data=structuredClone(batchSample);
  data.comparison.extraSetupMs=60;
  for(const p of data.comparison.pairs){
    const kind=data.trials[p.id].jobId;
    p.actualMs=[[130,100],[80,100],[180,120]][kind];
    p.comparable=kind!==2;
  }
  assert.deepEqual(batchSavings(data),[
    {ms:30,count:3,comparable:2},
    {ms:-20,count:null,comparable:2},
    {ms:null,count:null,comparable:0}
  ]);
});
