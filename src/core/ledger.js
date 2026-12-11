// Tamper-evident evidence ledger. Each verification is appended as one entry
// whose hash covers the previous entry's hash, so a judge (or an auditor, or
// the next agent in the chain) can prove that no verdict was rewritten after
// the fact. No database required: the ledger is a JSON array you can paste
// into a ticket.

import { canonicalJSON, sha256Hex } from './canonical.js';

export const GENESIS = '0'.repeat(64);

export class EvidenceLedger {
  constructor(entries = []) {
    this.entries = [...entries];
    this.seq = this.entries.length;
  }

  static async appendEntry(previous, payload) {
    const prevHash = previous ? previous.hash : GENESIS;
    const seq = previous ? previous.seq + 1 : 1;
    const body = {
      seq,
      at: payload.at,
      subject: payload.subject,
      verdict: payload.verdict,
      decision: payload.decision,
      claim_hash: payload.claim_hash,
      evidence_digest: payload.evidence_digest,
      prev_hash: prevHash,
    };
    const hash = await sha256Hex(canonicalJSON(body));
    return { ...body, hash };
  }

  async append(payload) {
    const previous = this.entries[this.entries.length - 1] ?? null;
    const entry = await EvidenceLedger.appendEntry(previous, payload);
    this.entries.push(entry);
    this.seq = entry.seq;
    return entry;
  }

  last() {
    return this.entries[this.entries.length - 1] ?? null;
  }

  toJSON() {
    return this.entries.map((e) => ({ ...e }));
  }

  // Re-derives every hash from the entry bodies and from the chain.
  static async verify(entries) {
    let prevHash = GENESIS;
    for (let i = 0; i < entries.length; i += 1) {
      const { hash, ...body } = entries[i];
      if (body.prev_hash !== prevHash) {
        return { ok: false, broken_at: body.seq ?? i + 1, reason: 'previous hash does not match the chain' };
      }
      const recomputed = await sha256Hex(canonicalJSON(body));
      if (recomputed !== hash) {
        return { ok: false, broken_at: body.seq ?? i + 1, reason: 'entry body was modified after it was sealed' };
      }
      prevHash = hash;
    }
    return { ok: true, entries: entries.length, head: prevHash };
  }
}
