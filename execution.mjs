import { plan } from "./vendor/stage-gang-lab/planner.mjs";
import { Gate } from "./vendor/stage-gang-lab/gang.mjs";
import { evaluate as migrationCost } from "./vendor/adaptive-workload-migration/migration.mjs";
import { solve } from "./vendor/dora-placement-planner/planner.mjs";
import { makeLock, configToml } from "./vendor/mesh-llm-bridge/topology.mjs";
import { prepare, verify } from "./vendor/mesh-llm-bridge/bridge.mjs";

// These are synthetic endpoint identities, never read from the user's machines.
const endpoint = { near: "11".repeat(32), far: "22".repeat(32) };
// One item in a batch of meeting notes. Both messages are fixed test data.
const prompt = "把會議紀錄整理成一行待辦。小安負責網路測試，報告週五前交。";
const sampleAnswer = "小安週五前交網路測試報告。";
const positive = n => Number.isFinite(n) && n > 0;

function allowed(routing, worker) {
  if (!worker || routing.eligible?.[worker.id] !== true || worker.trusted !== true) return false;
  if (!positive(worker.computeMs) || !Number.isSafeInteger(worker.capacityGiB) ||
      worker.capacityGiB <= 0) return false;
  if (worker.id === "near") return true;
  return Boolean(routing.activePath) && positive(worker.upMbps) && positive(worker.downMbps) &&
    Number.isFinite(worker.rttMs) && worker.rttMs >= 0;
}

// One GiB per synthetic layer, including its share of runtime headroom.
// planMs measures execution inside the stage group, excluding client I/O,
// cold start and queuing. These belong to the earlier placement decision.
function allocate(size, workers, chosen) {
  const far = workers.find(w => w.id === "far");
  // Each direction transfers 0.25 MB. Charge the full RTT just once per cycle.
  const linkMs = far ? {
    near: { far: far.rttMs + 2000 / far.upMbps },
    far: { near: 2000 / far.downMbps },
  } : {};
  return plan({
    layers: Array(size).fill(1024),
    gpus: workers.map(w => ({
      id: w.id, free: w.capacityGiB * 1024, reserve: 0,
      allowed: chosen === null || chosen === w.id,
      msPerLayer: w.computeMs / size,
    })),
    linkMs,
    maxStages: chosen === null ? 2 : 1,
  });
}

// Validate the stage assignment a second time against Dora's deployment budget.
// The dynamic stubs describe process placement; they do not start a GPU runtime.
function deployment(workers, stages) {
  const labels = { gpu: "yes" };
  return solve({
    machines: workers.map(w => ({ id: w.id, gib: w.capacityGiB, labels })),
    needs: Object.fromEntries(stages.map((s, i) => ["stage-" + i, s.mib / 1024])),
    dataflow: {
      nodes: stages.map((s, i) => ({
        id: "stage-" + i, path: "dynamic", deploy: { machine: s.id, labels },
        ...(i ? { inputs: { activation: "stage-" + (i - 1) + "/activation" } } : {}),
        outputs: [i === stages.length - 1 ? "result" : "activation"],
      })),
    },
  });
}

function providerCheck(result, fault, size) {
  // In this fixture the first stage is also the serving gateway. A target
  // header selects a provider, not a layer assignment or a physical GPU.
  const id = result.stages[0].id;
  const target = endpoint[id];
  const model = result.lock?.model ?? "lab/illustration-" + size;
  let request;
  try {
    request = prepare({
      id: fault === "model" ? model + "-stale" : model, kind: "llm",
      providers: [{ provider_id: target, workload_class: "causal_generation", available: fault !== "offline" }],
    }, model, target);
    request.body.messages = [{role:"user", content:result.prompt}];
  } catch (error) {
    result.status = "PROVIDER_FAILED";
    result.reason = error.message;
    result.events.push(result.reason);
    return;
  }
  const reply = {
    status: fault === "gone" ? 409 : 200,
    servedBy: fault === "missing" ? null :
      fault === "wrong" ? endpoint[id === "near" ? "far" : "near"] : target,
    body: { choices: fault === "empty" ? [] :
      [{ message: { role: "assistant", content: sampleAnswer } }] },
  };
  result.provider = { target, model, servedBy: reply.servedBy, httpStatus: reply.status };
  result.dispatched = true;
  result.events.push("SIMULATED_REQUEST");
  try {
    const checked = verify(request, reply);
    result.response = checked.text;
    result.verified = true;
    result.status = "SERVED";
    result.reason = "VERIFIED";
  } catch (error) {
    result.status = "PROVIDER_FAILED";
    result.reason = error.message;
  }
  result.events.push(result.reason);
}

function assessNextJob(result, workers, options) {
  if (result.mode === "split") return "NO_SINGLE_HOST_FIT";
  const from = workers.find(w => w.id === result.stages[0].id);
  const to = workers.find(w => w.id !== from.id);
  if (!to) return "NO_ALTERNATE_HOST";
  if (to.capacityGiB * 1024 < result.stages[0].mib) return "ALTERNATE_VRAM";
  // The local worker is on the client side of the measured link. Mbps / 8
  // gives decimal MB/s. 2.4 equal work units per synthetic request.
  const params = {
    sourceRate: 2400 / from.computeMs,
    targetRate: 2400 / to.computeMs,
    goodputMBps: (from.id === "near" ? to.upMbps : from.downMbps) / 8,
    ...options,
  };
  const suggestion = migrationCost(params);
  result.migration = { from: from.id, to: to.id, ...suggestion };
  return suggestion.reason;
}

export function execute(input, routing) {
  const size = input.requiredGiB ?? routing.job?.requiredGiB;
  if (!Number.isSafeInteger(size) || size < 1 || size > 32) throw Error("INVALID_SIZE");
  const fault = input.providerFault === true ? "wrong" : input.providerFault || "ok";
  if (!["ok", "wrong", "missing", "gone", "empty", "model", "offline"].includes(fault))
    throw Error("INVALID_FAULT");
  const result = {
    prompt, response: null,
    mode: "none", status: "REJECTED", reason: "", stages: [], planMs: null,
    descriptor: null, lock: null, toml: null,
    ready: false, dispatched: false, verified: false, provider: null,
    migration: null, migrationReason: "NOT_SERVED", events: [],
  };
  function reject(reason) {
    result.reason = reason;
    result.events.push(reason);
    return result;
  }
  if (routing.job && routing.job.requiredGiB !== size) return reject("STALE_PLACEMENT");
  const workers = ["near", "far"].map(id => routing.workers.find(w => w.id === id))
    .filter(w => allowed(routing, w));
  if (!workers.length) return reject("NO_ELIGIBLE_HOST");
  const fits = workers.filter(w => w.capacityGiB >= size);
  if (fits.length && !fits.some(w => w.id === routing.chosen)) return reject("INVALID_SINGLE_PLACEMENT");
  if (workers.reduce((total, w) => total + w.capacityGiB, 0) < size) return reject("INSUFFICIENT_VRAM");
  if (!fits.length && routing.chosen != null) return reject("INVALID_SINGLE_PLACEMENT");
  const selected = allocate(size, workers, fits.length ? routing.chosen : null);
  if (!selected || !Number.isFinite(selected.ms)) return reject("NO_STAGE_PLAN");
  const { stages } = selected;
  const placement = deployment(workers, stages);
  if (!placement.descriptor) return reject("DORA_" + placement.status);
  result.mode = stages.length === 1 ? "single" : "split";
  result.stages = stages;
  result.planMs = selected.ms;
  result.descriptor = placement.descriptor;
  result.events.push("PLANNED", "DORA_PINNED");
  if (stages.length > 1) {
    result.lock = makeLock({
      model: "hf://example/illustration-" + size + "@" + "a".repeat(40),
      manifest_sha256: "01".repeat(32), layer_count: size,
      nodes: stages.map(stage => endpoint[stage.id]),
      cuts: stages.slice(1).map(stage => stage.start),
    });
    result.toml = configToml(result.lock);
    result.events.push("TOPOLOGY_LOCKED");
  }

  // A single admission simulation: relative ms, fake warm-up acknowledgements,
  // and a failure on the last stage. No shared ownership across execute() calls.
  const gate = new Gate();
  const token = gate.reserve(selected, 0, 100);
  if (token === null) return reject("RESERVATION_FAILED");
  result.events.push("RESERVED");
  for (const [i, stage] of stages.entries()) {
    if (input.failWarm && i === stages.length - 1) break;
    gate.warmed(token, stage.id, i + 1);
    result.events.push("WARM_" + stage.id.toUpperCase());
  }
  result.ready = gate.canServe(token, 10);
  if (!result.ready) {
    gate.abort(token);
    result.status = "WARM_FAILED";
    result.reason = "WARMUP_FAILED";
    result.events.push(result.reason, "RELEASED");
    return result;
  }
  result.events.push("READY");
  providerCheck(result, fault, size);
  gate.abort(token);
  result.events.push("RELEASED");
  // A separate, prospective checkpoint decision cannot rewrite the assignment.
  if (result.verified) result.migrationReason = assessNextJob(result, workers, input.migration);
  return result;
}
