// Compare future wall-clock seconds from a single decision point.
export const baseline = Object.freeze({
  remaining: 2400, completed: 3000, sourceRate: 40, targetRate: 100,
  downtime: 2, warmup: 3, checkpointMB: 800, goodputMBps: 100,
  compatible: true, deadline: 75, minGain: 5, cooldownLeft: 0,
});

export const scenarios = {
  normal: {},
  slowLink: { goodputMBps: 10 },
  early: { completed: 100 },
  late: { remaining: 400 },
  cooldown: { cooldownLeft: 12 },
  urgent: { cooldownLeft: 12, deadline: 45 },
  impossible: { deadline: 30 },
};

export function evaluate(options = {}) {
  for (const key of Object.keys(options)) {
    if (!Object.hasOwn(baseline, key)) throw new Error('Unknown option: ' + key);
  }
  const x = { ...baseline, ...options };
  for (const [key, value] of Object.entries(x)) {
    if (key === 'compatible' ? typeof value !== 'boolean' :
      !Number.isFinite(value) || value < 0 ||
      (value === 0 && ['sourceRate','targetRate','goodputMBps'].includes(key))) {
      throw new RangeError('Invalid ' + key);
    }
  }
  if (x.remaining === 0) return {
    plans: [], fastest: null, action: 'COMPLETE', reason: 'NO_WORK', savedSeconds: 0,
  };
  const savedPerUnit = 1 / x.sourceRate - 1 / x.targetRate;
  const stay = {
    mode: 'STAY', pause: 0, transfer: 0, warmup: 0, replay: 0,
    compute: x.remaining / x.sourceRate, breakEven: null,
  };
  const move = (mode, transfer, replay) => ({
    mode, pause: x.downtime, transfer, warmup: x.warmup, replay,
    compute: x.remaining / x.targetRate,
    breakEven: savedPerUnit > 0
      ? (x.downtime + transfer + x.warmup + replay) / savedPerUnit : null,
  });
  const plans = [stay, move('RESTART', 0, x.completed / x.targetRate)];
  if (x.compatible) plans.push(move('RESTORE', x.checkpointMB / x.goodputMBps, 0));
  for (const plan of plans) {
    plan.total = plan.pause + plan.transfer + plan.warmup + plan.replay + plan.compute;
    if (!Number.isFinite(plan.total) || !Number.isFinite(plan.breakEven ?? 0))
      throw new RangeError('Cost outside numeric range');
    plan.meetsDeadline = plan.total <= x.deadline;
  }
  // Ties prefer staying, then restarting without state transfer.
  const fastest = plans.reduce((a, b) => b.total < a.total ? b : a);
  const result = (choice, reason) => ({
    plans, fastest: fastest.mode, action: choice?.mode ?? 'INFEASIBLE', reason,
    savedSeconds: choice ? stay.total - choice.total : null,
  });
  if (!fastest.meetsDeadline) return result(null, 'DEADLINE_MISS');
  if (!stay.meetsDeadline) return result(fastest, 'DEADLINE_RESCUE');
  if (fastest === stay) return result(stay, 'LOCAL_FASTEST');
  if (x.cooldownLeft > 0) return result(stay, 'COOLDOWN');
  if (stay.total - fastest.total < x.minGain) return result(stay, 'SMALL_GAIN');
  return result(fastest, 'GAIN');
}
