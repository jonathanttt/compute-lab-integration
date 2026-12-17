// Pure admission decision. Each snapshot must already cover all local sessions.
export const defaults = {
  startHour: 19,
  endHour: 8, // local wall time, end excluded
  ttlMs: 5000,
  quietMs: 10000,
  minimumIdleSec: 120,
  maxGpuPct: 35,
  reserveMiB: 2048,
  maxWatts: 100,
};
const nonnegative = (n) => Number.isFinite(n) && n >= 0;
const hour = (n) => Number.isInteger(n) && n >= 0 && n < 24;
function inWindow(utcMs, zone, p) {
  const localHour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      hour: "2-digit",
    }).format(utcMs),
  );
  return p.startHour < p.endHour
    ? localHour >= p.startHour && localHour < p.endHour
    : localHour >= p.startHour || localHour < p.endHour;
}

export function evaluate(sample, job, now, previous = {}, config = {}) {
  const p = { ...defaults, ...config };
  const deny = (reason) => ({
    action: previous.action === "ALLOW" ? "DRAIN" : "HOLD",
    reason,
    quietSince: null,
    checkedAt: now,
  });
  if (
    !hour(p.startHour) ||
    !hour(p.endHour) ||
    p.startHour === p.endHour ||
    Object.keys(defaults).some((k) => !nonnegative(p[k])) ||
    p.maxGpuPct > 100
  ) {
    throw Error("Invalid borrowing policy");
  }
  if (
    !sample ||
    !job ||
    !nonnegative(now) ||
    !nonnegative(sample.at) ||
    now < sample.at ||
    now - sample.at > p.ttlMs ||
    now < previous.checkedAt
  )
    return deny("STALE");
  if (
    !sample.zone ||
    typeof sample.zone !== "string" ||
    ![
      sample.idleSec,
      sample.gpuPct,
      sample.availableMiB,
      sample.writeBudgetMiB,
      sample.energyBudgetWh,
      job.mib,
      job.writeMiB,
      job.watts,
      job.seconds,
    ].every(nonnegative) ||
    sample.gpuPct > 100 ||
    !job.seconds ||
    !job.mib
  )
    return deny("UNKNOWN");
  if (sample.consent !== true) return deny("CONSENT");
  if (sample.interactive !== false || sample.idleSec < p.minimumIdleSec)
    return deny("FOREGROUND");
  if (sample.ac !== true) return deny("POWER");
  if (sample.diskHealthy !== true) return deny("STORAGE");
  if (sample.gpuPct > p.maxGpuPct) return deny("GPU_BUSY");
  if (sample.availableMiB < job.mib + p.reserveMiB) return deny("MEMORY");
  if (job.writeMiB > sample.writeBudgetMiB) return deny("WRITE_BUDGET");
  if (job.watts > p.maxWatts || (job.watts * job.seconds) / 3600 > sample.energyBudgetWh)
    return deny("ENERGY");
  try {
    if (!inWindow(now, sample.zone, p)) return deny("HOURS");
  } catch {
    return deny("TIME_ZONE");
  }
  const continuous =
    nonnegative(previous.checkedAt) &&
    now - previous.checkedAt <= p.ttlMs &&
    nonnegative(previous.sampleAt) &&
    sample.at >= previous.sampleAt &&
    sample.at - previous.sampleAt <= p.ttlMs;
  const quietSince =
    continuous && nonnegative(previous.quietSince) ? previous.quietSince : now;
  const ready = now - quietSince >= p.quietMs;
  return {
    action: ready ? "ALLOW" : previous.action === "ALLOW" ? "DRAIN" : "HOLD",
    reason: ready ? "READY" : "QUIET_PERIOD",
    quietSince,
    checkedAt: now,
    sampleAt: sample.at,
  };
}
