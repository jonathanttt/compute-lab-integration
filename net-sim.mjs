// Synthetic, event-driven network. No sockets, wall clock or local hardware.
// Times are absolute milliseconds from batch start unless named as costs.
// Both payload sizes use decimal MB. Throughput uses decimal megabits/second.
const packetBytes = 1200;
const maxWaves = 16;

function check(ok, name) {
  if (!ok) throw new RangeError("Invalid network " + name);
}

function number(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max;
}

function identifier(value) {
  return typeof value === "string" && value.length <= 128 && value.trim() !== "";
}

function validate({ nodes, edges, tasks, origin, seed }) {
  check(Array.isArray(nodes) && nodes.length >= 1 && nodes.length <= 32, "nodes");
  check(Array.isArray(edges) && edges.length <= 256, "edges");
  check(Array.isArray(tasks) && tasks.length <= 256, "tasks");
  check(Number.isInteger(seed) && number(seed, 0, 0xffffffff), "seed");
  const hosts = new Set();
  for (const n of nodes) {
    check(n && identifier(n.id) && !hosts.has(n.id), "host id");
    check(number(n.factor, 0.001, 1000) && number(n.coldMs, 0, 1e9), "service");
    check(number(n.guardMs, 0, 1e9) && (n.untilMs === null || number(n.untilMs, 0, 1e9)), "loan");
    check(n.blocked === null || identifier(n.blocked), "blocker");
    hosts.add(n.id);
  }
  check(hosts.has(origin), "origin");
  const vertices = new Set(hosts), ids = new Set();
  for (const e of edges) {
    check(e && identifier(e.id) && !ids.has(e.id), "link id");
    check(identifier(e.from) && identifier(e.to) && e.from !== e.to, "endpoints");
    check(["eth", "wifi", "wan"].includes(e.kind) && typeof e.enabled === "boolean", "link");
    check(number(e.rtt, 0, 1e6) && number(e.jitter, 0, 1e6), "delay");
    check(number(e.loss, 0, 100) && number(e.mbps, 0.001, 1e6), "capacity");
    vertices.add(e.from).add(e.to);
    ids.add(e.id);
  }
  check(vertices.size <= 128, "size");
  let previous = 0;
  for (const t of tasks) {
    check(t && ["short", "medium", "long"].includes(t.kind), "task kind");
    check(number(t.atMs, previous, 1e9) && number(t.baseMs, 0, 1e6), "arrival or work");
    check(number(t.mb, 0, 1e5) && number(t.replyMb, 0, 1e5), "payload");
    previous = t.atMs;
  }
  return hosts;
}

// Each task/link pair has its own trace. Toggling a link or reordering hosts
// cannot change observed loss or jitter on a different candidate path.
function stream(seed, index, id) {
  let state = Math.imul(seed ^ (index + 1), 0x9e3779b1);
  for (let i = 0; i < id.length; i++) state = Math.imul(state ^ id.charCodeAt(i), 0x01000193);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let z = Math.imul(state ^ (state >>> 15), 1 | state);
    z ^= z + Math.imul(z ^ (z >>> 7), 61 | z);
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
}

// Fluid transmission with 1200-byte logical packets. Stochastically round
// expected drops once per wave instead of simulating individual UDP packets.
// Additional waves cost one RTT plus serialization of the missing fraction.
// This is a scheduling model, not QUIC congestion control.
function transfer(mb, e, random) {
  const bytes = Math.round(mb * 1e6), packets = Math.ceil(bytes / packetBytes);
  const waves = [bytes];
  let missing = packets, retries = 0;
  for (let i = 1; missing && i <= maxWaves; i++) {
    missing = Math.floor(missing * e.loss / 100 + random());
    if (!missing) break;
    if (i === maxWaves) return null;
    waves.push(Math.round(bytes * missing / packets));
    retries += missing;
  }
  return { waves, retries };
}

function sample(edge, task, index, seed) {
  if (!edge.enabled || edge.loss === 100) return null;
  const random = stream(seed, index, edge.id);
  const rtt = Math.max(0, edge.rtt + (2 * random() - 1) * edge.jitter);
  const up = transfer(task.mb, edge, random), down = transfer(task.replyMb, edge, random);
  return up && down ? { rtt, up, down } : null;
}

// Full duplex calendars store only serialization, not propagation or CPU
// time. Already reserved intervals stay put. A short upload or reply may
// fit before another task's future reservation on the same directed link.
function nextGap(calendar, at, length) {
  if (!length) return at;
  let time = at;
  for (const [start, end] of calendar) {
    if (time + length <= start) break;
    if (time < end) time = end;
  }
  return time;
}

function transmit(at, arc, profile, reply) {
  const departMs = at;
  const calendar = reply ? arc.reverse : arc.forward;
  const { waves, retries } = reply ? profile.down : profile.up;
  const slots = [];
  let queueMs = 0, bytes = 0, busyMs = 0;
  for (const size of waves) {
    if (slots.length) at += profile.rtt;
    const length = size * 8 / (1000 * arc.edge.mbps);
    const start = nextGap(calendar, at, length);
    queueMs += start - at;
    at = start + length;
    if (length) slots.push([start, at]);
    busyMs += length;
    bytes += size;
  }
  return { arc, calendar, slots, departMs, reply, arrival: at + profile.rtt / 2, queueMs, bytes, busyMs, retries };
}

// Earliest-arrival Dijkstra for uploads. For this task each edge trace is
// fixed and nextGap is nondecreasing in departure time (FIFO property).
// Only infrastructure vertices can be transit nodes. The application
// returns on the same path, and host selection compares full finish times.
function uploads(origin, at, graph, hosts, traces) {
  const best = new Map([[origin, { arrival: at, steps: [] }]]);
  const done = new Set();
  while (true) {
    let next = null;
    for (const [id, row] of best) {
      if (!done.has(id) && (next === null || row.arrival < best.get(next).arrival)) next = id;
    }
    if (next === null) break;
    done.add(next);
    if (hosts.has(next) && next !== origin) continue;
    const current = best.get(next);
    for (const arc of graph.get(next) ?? []) {
      const trace = traces[arc.index];
      if (!trace || done.has(arc.to)) continue;
      const step = transmit(current.arrival, arc, trace, false);
      if (step.arrival >= (best.get(arc.to)?.arrival ?? Infinity)) continue;
      best.set(arc.to, { arrival: step.arrival, steps: [...current.steps, step] });
    }
  }
  return best;
}

function candidate(node, state, task, route, traces, origin) {
  const { atMs } = task;
  const computeMs = task.baseMs * node.factor;
  const coldMs = state.started ? 0 : node.coldMs;
  const expired = node.untilMs !== null && atMs >= node.untilMs;
  const blocker = node.blocked ?? (expired ? "FOREGROUND" : !route ? "NO_PATH" : null);
  if (!route) {
    return { row: { id: node.id, blocker, path: [], edgeIds: [], queueMs: 0, networkMs: 0,
      uploadMs: 0, replyMs: 0, linkQueueMs: 0, retries: 0, computeMs, coldMs, startMs: null, finishMs: null } };
  }

  // CPU reservations are FIFO by dispatch order, even for different upload
  // paths. The CPU becomes free before its result finishes travelling back.
  const queueMs = Math.max(0, state.freeMs - route.arrival);
  const startMs = route.arrival + queueMs + coldMs;
  const freeMs = startMs + computeMs;
  const steps = [...route.steps];
  let finishMs = freeMs;
  for (let i = route.steps.length - 1; i >= 0; i--) {
    const { arc } = route.steps[i];
    const step = transmit(finishMs, arc, traces[arc.index], true);
    steps.push(step);
    finishMs = step.arrival;
  }
  const uploadMs = route.arrival - atMs, replyMs = finishMs - freeMs;
  const drain = node.untilMs !== null && finishMs + node.guardMs > node.untilMs;
  return {
    steps, freeMs,
    row: {
      id: node.id, blocker: blocker ?? (drain ? "DRAIN" : null),
      path: [origin, ...route.steps.map(s => s.arc.to)],
      edgeIds: route.steps.map(s => s.arc.edge.id),
      queueMs, networkMs: uploadMs + replyMs, uploadMs, replyMs,
      linkQueueMs: steps.reduce((v, s) => v + s.queueMs, 0),
      retries: steps.reduce((v, s) => v + s.retries, 0),
      computeMs, coldMs, startMs, finishMs,
    },
  };
}

function commit(winner, state, links) {
  state.started = true;
  state.freeMs = winner.freeMs;
  return winner.steps.map(step => {
    step.calendar.push(...step.slots);
    step.calendar.sort((a, b) => a[0] - b[0]);
    const { arc, reply, queueMs, retries, departMs, arrival } = step;
    const link = links[arc.index];
    if (!reply) link.uses++;
    for (const k of ["queueMs", "busyMs", "bytes", "retries"]) link[k] += step[k];
    return {
      id: arc.edge.id, from: reply ? arc.to : arc.from, to: reply ? arc.from : arc.to,
      reply, queueMs, retries, departMs, arriveMs: arrival,
    };
  });
}

export function simulate(cfg) {
  const hosts = validate(cfg);
  const { nodes, edges, tasks, origin, seed } = cfg;
  const graph = new Map();
  const links = edges.map((edge, index) => {
    const a = [], b = [];
    function add(from, to, forward, reverse) {
      if (!graph.has(from)) graph.set(from, []);
      graph.get(from).push({ from, to, edge, index, forward, reverse });
    }
    add(edge.from, edge.to, a, b);
    add(edge.to, edge.from, b, a);
    return { id: edge.id, uses: 0, queueMs: 0, busyMs: 0, retries: 0, bytes: 0 };
  });
  const workers = nodes.map(() => ({ started: false, freeMs: 0 }));
  const jobs = tasks.map((task, index) => {
    // One synthetic snapshot is known at dispatch and reused for replay.
    // No future tasks influence this choice. Prediction error and changing
    // conditions mid-transfer are deliberately outside this scenario model.
    const traces = edges.map(e => sample(e, task, index, seed));
    const best = uploads(origin, task.atMs, graph, hosts, traces);
    const choices = nodes.map((n, i) => candidate(n, workers[i], task, best.get(n.id), traces, origin));
    let winner = -1;
    for (let i = 0; i < choices.length; i++) {
      const row = choices[i].row;
      if (!row.blocker && (winner < 0 || row.finishMs < choices[winner].row.finishMs)) winner = i;
    }
    const segments = winner >= 0 ? commit(choices[winner], workers[winner], links) : [];
    return { kind: task.kind, atMs: task.atMs, selected: nodes[winner]?.id ?? null, segments,
      routes: choices.map(c => c.row) };
  });
  return { jobs, links };
}
