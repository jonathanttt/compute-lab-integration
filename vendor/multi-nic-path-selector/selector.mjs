const defaults = {
  windowSize: 6,
  minSamples: 2,
  failAfter: 2,
  recoverAfter: 2,
  marginMs: 5,
  wins: 2,
  holdRounds: 2,
  timeoutMs: 160,
  staleMs: 2000,
};

function settings(options) {
  const config = { ...defaults, ...options };
  for (const [key, value] of Object.entries(config)) {
    if (!Object.hasOwn(defaults, key)) throw new TypeError("Unknown option: " + key);
    const count = !key.endsWith("Ms");
    const allowZero = key === "holdRounds" || key === "marginMs";
    if (
      !(count ? Number.isSafeInteger(value) : Number.isFinite(value)) ||
      (allowZero ? value < 0 : value <= 0)
    ) {
      throw new RangeError("Invalid value for " + key);
    }
  }
  return config;
}

class Path {
  samples = [];
  eligible = false;
  recovering = false;
  successes = 0;
  misses = 0;
  lastSuccess = -Infinity;

  observe(now, rtt, config) {
    this.samples.push(rtt);
    if (this.samples.length > config.windowSize) this.samples.shift();

    // The age of a successful observation matters even when probes keep timing out.
    if (
      this.samples.every((x) => x === null) ||
      (this.lastSuccess !== -Infinity && now - this.lastSuccess >= config.staleMs)
    ) {
      this.successes = 0;
      this.recovering ||= this.eligible;
      this.eligible = false;
    }
    if (rtt === null) {
      this.successes = 0;
      if (++this.misses >= config.failAfter) {
        this.eligible = false;
        this.recovering = true;
      }
    } else {
      this.lastSuccess = now;
      this.misses = 0;
      if (++this.successes >= (this.recovering ? config.recoverAfter : config.minSamples)) {
        this.eligible = true;
        this.recovering = false;
      }
    }

    // Never turn a timeout into either a successful RTT or a zero-latency route.
    const good = this.samples.filter((x) => x !== null).sort((a, b) => a - b);
    const p95 = good.length ? good[Math.ceil(0.95 * good.length) - 1] : null;
    const loss = (this.samples.length - good.length) / this.samples.length;
    const score = p95 === null ? null : p95 + loss * config.timeoutMs;
    return { eligible: this.eligible, p95, loss, score };
  }
}

export class Selector {
  #config;
  #paths;
  #last = null;
  #active = null;
  #challenger = null;
  #wins = 0;
  #hold = 0;
  #round = 0;

  constructor(ids, options = {}) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(ids).size !== ids.length
    ) {
      throw new TypeError("Expected distinct, nonempty path names");
    }
    this.#config = settings(options);
    this.#paths = new Map(ids.map((id) => [id, new Path()]));
  }

  step(nowMs, probes) {
    if (!Number.isFinite(nowMs) || (this.#last !== null && nowMs <= this.#last)) {
      throw new RangeError("Round timestamps must be finite and strictly increasing");
    }
    if (!probes || typeof probes !== "object" || Array.isArray(probes)) {
      throw new TypeError("Expected a probe record");
    }
    // Validate the entire round before mutating any path.
    const readings = Array.from(this.#paths.keys(), (id) => {
      const rtt = Object.hasOwn(probes, id) ? probes[id] : null;
      if (rtt !== null && (!Number.isFinite(rtt) || rtt < 0)) {
        throw new RangeError("Invalid RTT for " + id);
      }
      return [id, rtt];
    });
    const stale = this.#last !== null && nowMs - this.#last >= this.#config.staleMs;
    if (stale) {
      for (const id of this.#paths.keys()) this.#paths.set(id, new Path());
      this.#round = 0;
      this.#select(null);
    }
    this.#last = nowMs;
    this.#round++;
    const paths = Object.fromEntries(
      readings.map(([id, rtt]) => [
        id,
        this.#paths.get(id).observe(nowMs, rtt, this.#config),
      ]),
    );

    // Configured order breaks a cold-start tie. A tie never dislodges an incumbent.
    let best = null;
    for (const id of this.#paths.keys()) {
      if (paths[id].eligible && (best === null || paths[id].score < paths[best].score))
        best = id;
    }
    const reason = this.#decide(paths, best);
    return { active: this.#active, reason: stale ? "stale" : reason, paths };
  }

  #select(id) {
    this.#hold = this.#active !== null && id !== null ? this.#config.holdRounds : 0;
    this.#active = id;
    this.#resetWins();
  }

  #resetWins() {
    this.#wins = 0;
    this.#challenger = null;
  }

  #decide(paths, best) {
    if (best === null) {
      this.#select(null);
      return this.#round < this.#config.minSamples ? "warmup" : "unavailable";
    }
    if (this.#active === null) {
      this.#select(best);
      return "selected";
    }
    if (!paths[this.#active].eligible) {
      this.#select(best);
      return "failover";
    }
    if (this.#hold > 0) {
      this.#hold--;
      return "hold";
    }
    if (paths[this.#active].score - paths[best].score <= this.#config.marginMs) {
      this.#resetWins();
      return "stable";
    }
    if (best !== this.#challenger) {
      this.#challenger = best;
      this.#wins = 0;
    }
    if (++this.#wins < this.#config.wins) return "pending";
    this.#select(best);
    return "switch";
  }
}
