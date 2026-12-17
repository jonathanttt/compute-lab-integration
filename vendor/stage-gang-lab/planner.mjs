// Reference search for tiny fleets. Each GPU owns at most one contiguous stage.
const positive = (n) => Number.isFinite(n) && n > 0;
const valid = (n) => Number.isFinite(n) && n >= 0;

export function plan({ layers, gpus, linkMs, maxStages = 3 }) {
  if (
    !Array.isArray(layers) ||
    !layers.length ||
    !layers.every(positive) ||
    !Number.isInteger(maxStages) ||
    maxStages < 1 ||
    !Array.isArray(gpus) ||
    new Set(gpus.map((g) => g.id)).size !== gpus.length ||
    !gpus.every(
      (g) =>
        typeof g.id === "string" &&
        g.id.length &&
        valid(g.free) &&
        valid(g.reserve) &&
        positive(g.msPerLayer),
    )
  ) {
    throw Error("Invalid layers, capacity or duplicate GPU identity");
  }
  let winner;
  function search(start, stages, cost) {
    if (winner && cost >= winner.ms) return;
    if (start === layers.length) {
      const back = stages.length === 1 ? 0 : linkMs?.[stages.at(-1).id]?.[stages[0].id];
      if (valid(back) && (!winner || cost + back < winner.ms))
        winner = { ms: cost + back, stages };
      return;
    }
    if (stages.length >= maxStages) return;
    for (const gpu of gpus) {
      if (gpu.allowed !== true || stages.some((s) => s.id === gpu.id)) continue;
      const transfer = stages.length ? linkMs?.[stages.at(-1).id]?.[gpu.id] : 0;
      if (!valid(transfer)) continue;
      let mib = 0;
      for (let end = start + 1; end <= layers.length; end++) {
        mib += layers[end - 1];
        if (mib + gpu.reserve > gpu.free) break;
        const stage = { id: gpu.id, start, end, mib };
        search(end, [...stages, stage], cost + transfer + (end - start) * gpu.msPerLayer);
      }
    }
  }
  search(0, [], 0);
  return winner ?? null;
}
