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
      if (!slot.active || slot.active.started) continue;
      if (atMs >= slot.active.expiresAtMs) {
        slot.active = null;
        this.counters.expiredReclaimed += 1;
      } else if (this.foreground || (this.foregroundAtMs !== null && atMs >= this.foregroundAtMs)) {
        slot.active = null;
        this.counters.revokedByForeground += 1;
      }
    }
  }

  setForeground(active, { foregroundAtMs = null } = {}) {
    if (foregroundAtMs !== null) finiteNonNegative(foregroundAtMs, "foregroundAtMs");
    const atMs = this.now();
    // Apply a scheduled handback even if the first subsequent call clears it.
    this.reap(atMs);
    this.foreground = Boolean(active);
    this.foregroundAtMs = foregroundAtMs;
    return this.status(atMs);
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
      estimatedServiceMs,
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
    if (this.foregroundAtMs !== null &&
        atMs + slot.active.estimatedServiceMs + this.guardMs > this.foregroundAtMs) {
      slot.active = null;
      this.counters.revokedByForeground += 1;
      return { ok: false, status: 409, code: "DRAIN" };
    }
    slot.seenToken = Math.max(slot.seenToken, token);
    slot.active.started = true;
    slot.active.startedAtMs = atMs;
    return { ok: true, status: 200, slotIndex, token, leaseId };
  }

  // Clients may cancel a pending grant. Only the worker can finish a started job.
  release(grant = {}, completed = false) {
    return this.#clear(grant, completed, completed);
  }

  finish(grant, succeeded) {
    return this.#clear(grant, true, succeeded);
  }

  #clear({ leaseId, slotIndex, token }, started, succeeded) {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= this.slots.length) {
      return false;
    }
    const slot = this.slots[slotIndex];
    if (!slot.active || slot.active.leaseId !== leaseId || slot.active.token !== token) {
      return false;
    }
    if (slot.active.started !== started) return false;
    if (succeeded) this.counters.completed += 1;
    slot.active = null;
    return true;
  }
}
