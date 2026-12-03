// clock.mjs — the server clock (R-TIME-4). In test mode it can be frozen and advanced (R-TEST-5); it sets time values
// only and never the length of a real wait (R-TEST-6, R-LEASE-8).

export class Clock {
  constructor() {
    this.frozenAt = null; // ms, or null when the clock runs
    this.offset = 0; // added to the real clock while it runs
  }

  now() {
    return this.frozenAt ?? Date.now() + this.offset;
  }

  freeze(ms) {
    this.frozenAt = ms;
    this.offset = 0;
  }

  unfreeze() {
    this.frozenAt = null;
    this.offset = 0;
  }

  // A frozen clock moves forward. A running clock moves forward too, by an offset; the contract names only the frozen
  // case, and refusing the other would fail a suite that advances a running clock.
  advance(ms) {
    if (this.frozenAt !== null) this.frozenAt += ms;
    else this.offset += ms;
  }

  get frozen() {
    return this.frozenAt !== null;
  }
}

export const iso = (ms) => new Date(ms).toISOString();
