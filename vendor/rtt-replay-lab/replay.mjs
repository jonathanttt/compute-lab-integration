// A window contains simultaneous probe series for two candidate paths (ms).
// Policies get only the prefix ending BEFORE the evaluated window.
export function percentile(values, q) {
  if (!values.length || !(q > 0 && q <= 1)) throw new RangeError("Invalid quantile input");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(q * sorted.length) - 1];
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const min = (xs) => xs.reduce((a, b) => Math.min(a, b), Infinity);
const p95 = (xs) => percentile(xs, 0.95);

export const strategies = {
  fixed: () => 0,
  bestEver: (last, best) => best,
  recentMin: min,
  recentMean: mean,
  recentP95: p95,
  recentMiss: (last, best, limit) => last.filter((x) => x > limit).length / last.length,
};

function validate(windows) {
  if (!Array.isArray(windows) || windows.length < 2) throw Error("Need at least two windows");
  for (const w of windows) {
    if (
      !Array.isArray(w) ||
      w.length !== 2 ||
      w.some(
        (xs) =>
          !Array.isArray(xs) ||
          !xs.length ||
          xs.some((ms) => !Number.isFinite(ms) || ms <= 0),
      ) ||
      w[0].length !== w[1].length
    ) {
      throw Error(
        "Expected a pair of equally sized, nonempty positive RTT arrays per window",
      );
    }
  }
}

export function replay(windows, policy, { limit = 10, initial = 0, switchMs = 0 } = {}) {
  validate(windows);
  if (
    ![0, 1].includes(initial) ||
    !Number.isFinite(limit) ||
    limit <= 0 ||
    !Number.isFinite(switchMs) ||
    switchMs < 0 ||
    !Object.hasOwn(strategies, policy)
  ) {
    throw Error("Invalid replay options");
  }
  const score = strategies[policy];
  const best = [Infinity, Infinity];
  const samples = [],
    decisions = [];
  let current = initial,
    switches = 0;
  for (let t = 1; t < windows.length; t++) {
    const scores = windows[t - 1].map((xs, path) => {
      best[path] = Math.min(best[path], min(xs));
      return score(xs, best[path], limit);
    });
    const next = scores[1 - current] < scores[current] ? 1 - current : current;
    const switched = next !== current;
    if (switched) switches++;
    current = next;
    const observed = windows[t][current];
    // A one-time blocking pause affects only the first sample after a switch.
    const charged = observed.map((v, i) => v + (switched && i === 0 ? switchMs : 0));
    for (const value of charged) samples.push(value);
    decisions.push({
      t,
      scores,
      path: current,
      switched,
      misses: charged.filter((v) => v > limit).length,
    });
  }
  return { decisions, samples, switches };
}

// Pool individual samples across symmetric starts, never average percentiles.
export function compare(windows, options = {}) {
  return Object.keys(strategies).map((policy) => {
    const runs = [0, 1].map((initial) => replay(windows, policy, { ...options, initial }));
    const pooled = runs.flatMap((r) => r.samples);
    const limit = options.limit ?? 10;
    const round = (n) => Number(n.toFixed(3));
    return {
      policy,
      meanMs: round(mean(pooled)),
      p95Ms: p95(pooled),
      p99Ms: percentile(pooled, 0.99),
      missPct: round((100 * pooled.filter((v) => v > limit).length) / pooled.length),
      switchesPerRun: mean(runs.map((r) => r.switches)),
    };
  });
}
