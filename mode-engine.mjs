import { prepareNode, prepareEdge } from "./net-controls.mjs";

// Compare one fixed inference under alternative deployments. All constants are
// illustrative. This is not a Z Boost, llama.cpp or Mesh-LLM benchmark.
const base = {sync: 4, jitter: 1, queue: 160, vram: 80, remoteDelay: 0};
export const modePresets = {
  default: {...base},
  chat: {...base, sync: 32},
  unstable: {...base, jitter: 70, remoteDelay: 390},
  split: {...base, vram: 4},
};
const task = {gib: 8, baseMs: 520, requestMB: 1, replyMB: 0.04, prompt: 128, tokens: 32};
const payload = task.requestMB + task.replyMB;
// First step processes the full prompt. Each subsequent step processes just
// one token. One hidden vector of 4096 fp16 elements crosses the cut per input
// token; each sampled token ID takes 4 bytes back to the first worker.
const activationMB = ((task.prompt + task.tokens - 1) * 8192 + task.tokens * 4) / 1e6;

function settings(options) {
  const o = {...base, ...options};
  for (const [key, max] of Object.entries({sync:128, jitter:80, queue:800, vram:80, remoteDelay:1200})) {
    if (!Number.isFinite(o[key]) || o[key] < (key === "vram" ? 1 : 0) || o[key] > max)
      throw new RangeError("Invalid " + key);
  }
  if (!Number.isInteger(o.sync)) throw new RangeError("Invalid sync");
  return o;
}

// Symmetric full-duplex links, store-and-forward. An exchange over a lossy
// link has a geometric expected attempts multiplier, a fluid approximation.
// Evaluate a correlated stress envelope: each exposed wait sees the link's
// jitter margin, plus the extra margin on A's access hop. Not a p95 estimate.
function graph(state) {
  const adj = new Map();
  function connect(a, b, link) {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push({to:b, ...link});
  }
  for (const raw of state.edges) {
    const e = prepareEdge(raw);
    if (!e.enabled || e.loss === 100 || state.disabled.has(e.from) || state.disabled.has(e.to)) continue;
    const scale = 100 / (100 - e.loss);
    const link = {id:e.id, serial:8000 * scale / e.mbps, sync:e.rtt * scale,
      jitter:e.jitter * scale, access:e.from === state.origin || e.to === state.origin ? scale : 0};
    connect(e.from, e.to, link);
    connect(e.to, e.from, link);
  }
  return {adj, hosts:new Set(state.nodes.map(n => n.id))};
}

// One Dijkstra pass per source/payload/wait profile. A workstation can be an
// endpoint only, even when dual-homed. The reply uses the reverse path.
function routes(net, source, mb, waits, extra) {
  const best = new Map([[source, {path:[source], edgeIds:[], transfer:0, sync:0, jitter:0, cost:0}]]);
  const pending = new Set([source]);
  while (pending.size) {
    let id;
    for (const k of pending) if (id === undefined || best.get(k).cost < best.get(id).cost) id = k;
    pending.delete(id);
    const prev = best.get(id);
    for (const e of net.adj.get(id) ?? []) {
      const transfer = prev.transfer + e.serial * mb;
      const sync = prev.sync + e.sync * waits;
      const jitter = prev.jitter + (e.jitter + extra * e.access) * waits;
      const cost = transfer + sync + jitter;
      if (best.has(e.to) && best.get(e.to).cost <= cost) continue;
      best.set(e.to, {path:[...prev.path,e.to], edgeIds:[...prev.edgeIds,e.id], transfer,sync,jitter,cost});
      if (!net.hosts.has(e.to)) pending.add(e.to);
    }
  }
  return best;
}

function legsFor(paths) {
  const out = paths.map(({path,edgeIds}) => ({path:[...path],edgeIds:[...edgeIds]}));
  return out.concat(paths.slice().reverse().map(({path,edgeIds}) =>
    ({path:[...path].reverse(), edgeIds:[...edgeIds].reverse()})));
}

function blocked(id, blocker) {
  return {id, blocker, hosts:[], totalMs:null, legs:[],
    parts:{queue:0, compute:0, transfer:0, sync:0, jitter:0, cold:0}};
}

// A run needs all its hosts until completion, including the handoff guard.
// Stages warm up concurrently but process one request sequentially. No
// throughput discount for "twice as many GPUs" on this dependent token chain.
function choose(id, candidates, paths, queue, fallback) {
  let best = null, reason = fallback;
  for (const c of candidates) {
    const first = paths?.get(c.hosts[0]);
    if (paths && !first) continue;
    const transfer = (first?.transfer ?? 0) + (c.cut?.transfer ?? 0);
    const sync = (first?.sync ?? 0) + (c.cut?.sync ?? 0);
    const jitter = (first?.jitter ?? 0) + (c.cut?.jitter ?? 0);
    const totalMs = queue + c.compute + transfer + sync + jitter + c.cold;
    if (totalMs > c.deadline) { reason = "趕不上前景交班"; continue; }
    if (best && best.totalMs <= totalMs) continue;
    best = {id, hosts:c.hosts, blocker:null, totalMs,
      parts:{queue,compute:c.compute,transfer,sync,jitter,cold:c.cold},
      paths:first ? (c.cut ? [first,c.cut] : [first]) : []};
  }
  return best ?? blocked(id, reason);
}

function candidate(a, b, cut) {
  const deadline = n => n.untilMs === null ? Infinity : n.untilMs - n.guardMs;
  return {hosts:b ? [a.id,b.id] : [a.id], cut,
    deadline:b ? Math.min(deadline(a), deadline(b)) : deadline(a),
    compute:task.baseMs * (b ? (a.factor + b.factor) / 2 : a.factor),
    cold:b ? Math.max(a.coldMs,b.coldMs) : a.coldMs};
}

function planner(state, o) {
  const net = graph(state), origin = state.origin;
  const client = state.nodes.find(n => n.id === origin);
  if (!client || !client.online || state.disabled.has(origin))
    return () => ["local","boost","rpc","split"].map(id => blocked(id, "起點離線"));

  const remote = state.nodes.filter(n => n !== client && !state.disabled.has(n.id));
  function gate(n, gib) {
    return prepareNode({...n, gib:Math.min(n.gib, o.vram)}, {...state.requirements, gib}).blocked;
  }
  const localBlock = gate(client, task.gib);
  const local = localBlock ? blocked("local", localBlock)
    : choose("local", [candidate(client)], null, 0, "本機無法執行");
  const single = remote.filter(n => !gate(n, task.gib)).map(n => candidate(n));
  const halves = remote.filter(n => !gate(n, task.gib / 2));
  const pairs = [];
  for (const a of halves) {
    const cuts = routes(net, a.id, activationMB, task.tokens, 0);
    for (const b of halves) if (a !== b && cuts.has(b.id)) pairs.push(candidate(a,b,cuts.get(b.id)));
  }
  const singleBlock = single.length ? "沒有到合格主機的路徑"
    : o.vram < task.gib ? "單卡上限不足 8 GiB" : "沒有符合 8 GiB 與借用條件的主機";
  const splitBlock = halves.length < 2 ? "需兩台各有 4 GiB 且可借的遠端主機" : "沒有可達的兩段路徑";

  // Same input and final reply for all three remote modes. Assume Boost's
  // bulk data is cached; count only *additional non-overlapped* waits. The
  // whole-request service has its own FIFO on top of common remote demand.
  return (sync, jitter) => {
    const once = routes(net, origin, payload, 1, jitter);
    const many = sync ? routes(net, origin, payload, 1 + sync, jitter) : once;
    return [local, choose("boost", single, many, o.remoteDelay, singleBlock),
      choose("rpc", single, once, o.remoteDelay + o.queue, singleBlock),
      choose("split", pairs, once, o.remoteDelay, splitBlock)];
  };
}

function winnerOf(rows) {
  let best = null;
  for (const r of rows) if (!r.blocker && (!best || r.totalMs < best.totalMs)) best = r;
  return best?.id ?? null;
}

export function planModes(state, options = {}) {
  const o = settings(options);
  const rows = planner(state, o)(o.sync, o.jitter);
  const modes = rows.map(({paths, ...row}) => ({...row, legs:legsFor(paths ?? [])}));
  return {winner:winnerOf(modes), modes};
}

// Keep topology gates and inter-stage paths fixed while scanning an axis.
// The first hop, winning host(s) and foreground feasibility may all change.
export function scanModes(state, options, key) {
  if (key !== "sync" && key !== "jitter") throw new RangeError("Invalid mode scan");
  const o = settings(options), run = planner(state, o);
  return Array.from({length:key === "sync" ? 129 : 81}, (_, i) =>
    winnerOf(key === "sync" ? run(i,o.jitter) : run(o.sync,i)));
}
