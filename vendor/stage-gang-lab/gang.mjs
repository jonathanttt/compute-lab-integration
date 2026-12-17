// An in-memory model of one coordinator. Time is caller-supplied monotonic ms.
export class Gate {
  #owners = new Map();
  #groups = new Map();
  #epoch = 0;
  #last = 0;

  tick(now) {
    if (!Number.isSafeInteger(now) || now < this.#last) throw Error("Invalid clock");
    this.#last = now;
    for (const [token, g] of this.#groups) {
      if (now >= g.expiry) this.abort(token);
    }
  }

  reserve(plan, now, ttl) {
    this.tick(now);
    if (!Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(now + ttl))
      throw Error("Invalid lease");
    const ids = plan?.stages.map((s) => s.id) ?? [];
    if (
      !ids.length ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => this.#owners.has(id))
    )
      return null;
    const token = ++this.#epoch;
    this.#groups.set(token, { ids, ready: new Set(), expiry: now + ttl });
    for (const id of ids) this.#owners.set(id, token);
    return token;
  }

  warmed(token, id, now) {
    this.tick(now);
    if (!this.#groups.has(token) || this.#owners.get(id) !== token) return false;
    this.#groups.get(token).ready.add(id);
    return true;
  }

  canServe(token, now) {
    this.tick(now);
    const g = this.#groups.get(token);
    return Boolean(g && g.ready.size === g.ids.length);
  }

  abort(token) {
    const g = this.#groups.get(token);
    if (!g) return false;
    for (const id of g.ids) if (this.#owners.get(id) === token) this.#owners.delete(id);
    this.#groups.delete(token);
    return true;
  }
}
