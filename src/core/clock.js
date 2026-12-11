// A virtual clock. Every scenario runs on one, which is what makes the
// sandbox deterministic: waiting for read-your-writes consistency costs
// nothing in wall-clock time, and two runs of the same scenario produce the
// same evidence byte for byte.

export class VirtualClock {
  constructor(startIso = '2026-12-12T01:00:00.000Z') {
    this.t = Date.parse(startIso);
  }

  now() {
    return this.t;
  }

  iso(at = this.t) {
    return new Date(at).toISOString();
  }

  advance(ms) {
    this.t += Math.max(0, ms);
    return this.t;
  }
}
