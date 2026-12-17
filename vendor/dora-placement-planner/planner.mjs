// Input order models daemon iteration order for the first-match baseline.
// Each named machine exposes one indivisible GPU budget in whole GiB.
const record = x => x !== null && typeof x === "object" && !Array.isArray(x);
const name = s => typeof s === "string" && s.length > 0 && s.trim() === s;
const budget = n => Number.isSafeInteger(n) && n >= 0;
const validLabels = x => record(x) && Object.entries(x).every(([k,v]) => name(k) && typeof v === "string");

function validate({machines, needs, dataflow}) {
  const nodes = dataflow?.nodes;
  for (const collection of [machines, nodes]) {
    if (!Array.isArray(collection) || !collection.length ||
        !collection.every(x => name(x?.id)) ||
        new Set(collection.map(x => x.id)).size !== collection.length)
      throw Error("Expected nonempty machines and nodes with distinct IDs");
  }
  if (nodes.length > 64 || machines.length > 32) throw Error("Small-fleet limit exceeded");
  if (!record(needs) || Object.keys(needs).length !== nodes.length)
    throw Error("Expected one budget per node");
  for (const m of machines) {
    if (!budget(m.gib) || !validLabels(m.labels)) throw Error("Invalid machine: " + m.id);
  }
  for (const node of nodes) {
    const d = node.deploy;
    if (!Object.hasOwn(needs, node.id) || !budget(needs[node.id]) ||
        !record(d) || (d.machine !== undefined && !name(d.machine)) ||
        (d.labels !== undefined && !validLabels(d.labels)) ||
        (!d.machine && !Object.keys(d.labels ?? {}).length))
      throw Error("Invalid budget or missing named placement constraints: " + node.id);
  }
}

function matches(machine, required) {
  return Object.entries(required ?? {}).every(([k,v]) =>
    Object.hasOwn(machine.labels,k) && machine.labels[k] === v);
}

export function solve(input, maxAttempts = 100000) {
  validate(input);
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) throw Error("Invalid attempt limit");
  const {machines, needs, dataflow} = input;
  const {nodes} = dataflow;
  const summarize = choices => machines.map(m => {
    const placed = nodes.filter((_,i) => choices[i] === m);
    return {id: m.id, capacity: m.gib, used: placed.reduce((acc,n) => acc + needs[n.id], 0),
      nodes: placed.map(n => n.id)};
  });

  // Dora resolves an explicit machine before looking at labels.
  const first = nodes.map(({deploy: d}) => machines.find(m =>
    d.machine ? d.machine === m.id : matches(m, d.labels)));
  const baseline = summarize(first);
  const unmatched = nodes.filter((_,i) => !first[i]).map(n => n.id);
  // Policy is deliberately stricter: an explicit placement must also satisfy labels.
  const allowed = nodes.map(({deploy: d}) => machines.filter(m =>
    (!d.machine || d.machine === m.id) && matches(m, d.labels)));
  const remaining = new Map(machines.map(m => [m, m.gib]));
  const chosen = [];
  let attempts = 0, backtracks = 0, exhausted = false;
  function search(i) {
    if (i === nodes.length) return true;
    const size = needs[nodes[i].id];
    for (const m of allowed[i]) {
      if (attempts === maxAttempts) {
        exhausted = true;
        return false;
      }
      attempts++;
      const free = remaining.get(m);
      if (size > free) continue;
      remaining.set(m, free - size);
      chosen.push(m);
      if (search(i + 1)) return true;
      chosen.pop();
      remaining.set(m, free);
      backtracks++;
      if (exhausted) return false;
    }
    return false;
  }

  const feasible = search(0);
  const result = {baseline, unmatched, attempts, backtracks, assignment: null, descriptor: null,
    status: exhausted ? "LIMIT" : feasible ? "PLACED" : "INFEASIBLE"};
  if (!feasible) return result;
  result.assignment = summarize(chosen);
  const descriptor = structuredClone(dataflow);
  descriptor.nodes.forEach((node,i) => { node.deploy.machine = chosen[i].id; });
  result.descriptor = descriptor;
  return result;
}
