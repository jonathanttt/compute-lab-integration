// Pure ESM worker-enforced slot reservation with Lease TTL, per-slot fencing,
// foreground drain protection, and single-start idempotency. Runs in both
// Node.js 22 and modern browsers with zero dependencies.

function finiteNonNegative(value, name, positive = false) {
  if (!Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    throw new RangeError(`Invalid ${name}`);
  }
}

export class LeaseGuard {
  constructor({
    capacityGiB = 24,
    slotGiB = 16,
    leaseMs = 300,
    guardMs = 100,
    now = () => performance.now(),
  } = {}) {
    finiteNonNegative(capacityGiB, "capacityGiB", true);
    finiteNonNegative(slotGiB, "slotGiB", true);
    finiteNonNegative(leaseMs, "leaseMs", true);
    finiteNonNegative(guardMs, "guardMs", false);
    if (slotGiB > capacityGiB) throw new RangeError("slotGiB cannot exceed capacityGiB");
    if (typeof now !== "function") throw new TypeError("now must be a clock function");

    this.capacityGiB = capacityGiB;
    this.slotGiB = slotGiB;
    this.leaseMs = leaseMs;
    this.guardMs = guardMs;
    this.now = now;
    this.serial = 0;
    this.foreground = false;
    this.foregroundAtMs = null;
    this.slots = Array.from({ length: Math.floor(capacityGiB / slotGiB) }, (_, index) => ({
      index,
      seenToken: 0,
      active: null,
    }));
    this.counters = {
      issued: 0,
      expiredReclaimed: 0,
      revokedByForeground: 0,
      staleTokenRejected: 0,
      expiredLeaseRejected: 0,
      duplicateStartRejected: 0,
      completed: 0,
    };
  }

  reap(atMs = this.now()) {
    finiteNonNegative(atMs, "atMs");
    for (const slot of this.slots) {
      if (slot.active && !slot.active.started && atMs >= slot.active.expiresAtMs) {
        slot.active = null;
        this.counters.expiredReclaimed += 1;
      }
    }
  }

  setForeground(active, { foregroundAtMs = null } = {}) {
    if (foregroundAtMs !== null) finiteNonNegative(foregroundAtMs, "foregroundAtMs");
    this.foreground = Boolean(active);
    this.foregroundAtMs = foregroundAtMs;
    if (this.foreground) {
      for (const slot of this.slots) {
        if (slot.active && !slot.active.started) {
          slot.active = null;
          this.counters.revokedByForeground += 1;
        }
      }
    }
    return this.status();
  }

  status(atMs = this.now()) {
    this.reap(atMs);
    const busySlots = this.slots.filter(s => s.active !== null).length;
    const startedSlots = this.slots.filter(s => s.active?.started).length;
    const foregroundActive = this.foreground ||
      (this.foregroundAtMs !== null && atMs >= this.foregroundAtMs);
    return {
      capacityGiB: this.capacityGiB,
      slotGiB: this.slotGiB,
      totalSlots: this.slots.length,
      freeSlots: foregroundActive ? 0 : this.slots.length - busySlots,
      busySlots,
      startedSlots,
      foreground: foregroundActive,
      foregroundAtMs: this.foregroundAtMs,
      guardMs: this.guardMs,
      leaseMs: this.leaseMs,
      counters: { ...this.counters },
    };
  }

  acquire({ estimatedServiceMs = 0, clientId = null } = {}, atMs = this.now()) {
    finiteNonNegative(estimatedServiceMs, "estimatedServiceMs");
    this.reap(atMs);
    if (this.foreground || (this.foregroundAtMs !== null && atMs >= this.foregroundAtMs)) {
      return { ok: false, status: 409, code: "FOREGROUND" };
    }
    if (this.foregroundAtMs !== null &&
        atMs + estimatedServiceMs + this.guardMs > this.foregroundAtMs) {
      return { ok: false, status: 409, code: "DRAIN" };
    }
    const slot = this.slots.find(s => s.active === null);
    if (!slot) return { ok: false, status: 429, code: "NO_SLOT" };

    const token = ++this.serial;
    const leaseId = globalThis.crypto.randomUUID();
    const expiresAtMs = atMs + this.leaseMs;
    slot.active = {
      leaseId,
      slotIndex: slot.index,
      token,
      clientId: typeof clientId === "string" ? clientId.slice(0, 64) : null,
      issuedAtMs: atMs,
      expiresAtMs,
      started: false,
    };
    this.counters.issued += 1;
    return {
      ok: true,
      status: 200,
      leaseId,
      slotIndex: slot.index,
      token,
      leaseMs: this.leaseMs,
      expiresAtMs,
    };
  }

  start({ leaseId, slotIndex, token } = {}, atMs = this.now()) {
    if (typeof leaseId !== "string" || !leaseId.trim() ||
        !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= this.slots.length ||
        !Number.isInteger(token) || token < 1) {
      return { ok: false, status: 403, code: "MISSING_LEASE" };
    }
    this.reap(atMs);
    const slot = this.slots[slotIndex];
    if (token < slot.seenToken || (slot.active && token < slot.active.token)) {
      this.counters.staleTokenRejected += 1;
      return { ok: false, status: 409, code: "STALE_TOKEN", seenToken: slot.seenToken };
    }
    if (!slot.active || slot.active.leaseId !== leaseId || slot.active.token !== token) {
      this.counters.expiredLeaseRejected += 1;
      return { ok: false, status: 409, code: "LEASE_EXPIRED" };
    }
    if (slot.active.started) {
      this.counters.duplicateStartRejected += 1;
      return { ok: false, status: 409, code: "DUPLICATE_START" };
    }
    slot.seenToken = Math.max(slot.seenToken, token);
    slot.active.started = true;
    slot.active.startedAtMs = atMs;
    return { ok: true, status: 200, slotIndex, token, leaseId };
  }

  release({ leaseId, slotIndex, token } = {}, completed = false) {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= this.slots.length) {
      return false;
    }
    const slot = this.slots[slotIndex];
    if (!slot.active || slot.active.leaseId !== leaseId || slot.active.token !== token) {
      return false;
    }
    if (completed && slot.active.started) this.counters.completed += 1;
    slot.active = null;
    return true;
  }
}
