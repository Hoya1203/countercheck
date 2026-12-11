import test from 'node:test';
import assert from 'node:assert/strict';

import { EvidenceLedger, GENESIS } from '../src/core/ledger.js';
import { canonicalJSON, digestOf } from '../src/core/canonical.js';

const payload = (n) => ({
  at: `2026-12-12T01:00:0${n}.000Z`,
  subject: `CC-100${n}`,
  verdict: 'verified',
  decision: 'settle',
  claim_hash: 'a'.repeat(64),
  evidence_digest: 'b'.repeat(64),
});

test('canonical JSON is key-order independent', () => {
  assert.equal(canonicalJSON({ a: 1, b: [2, { d: 4, c: 3 }] }), canonicalJSON({ b: [2, { c: 3, d: 4 }], a: 1 }));
  assert.equal(canonicalJSON({ a: 1, b: undefined }), '{"a":1}');
});

test('the first entry chains to genesis and later entries chain to the previous hash', async () => {
  const ledger = new EvidenceLedger();
  const first = await ledger.append(payload(1));
  const second = await ledger.append(payload(2));
  assert.equal(first.prev_hash, GENESIS);
  assert.equal(second.prev_hash, first.hash);
  assert.deepEqual(await EvidenceLedger.verify(ledger.toJSON()), { ok: true, entries: 2, head: second.hash });
});

test('editing a sealed verdict breaks the chain', async () => {
  const ledger = new EvidenceLedger();
  await ledger.append(payload(1));
  await ledger.append(payload(2));
  const tampered = ledger.toJSON();
  tampered[0].verdict = 'verified_degraded';
  const check = await EvidenceLedger.verify(tampered);
  assert.equal(check.ok, false);
  assert.equal(check.broken_at, 1);
});

test('removing an entry breaks the chain', async () => {
  const ledger = new EvidenceLedger();
  await ledger.append(payload(1));
  await ledger.append(payload(2));
  await ledger.append(payload(3));
  const tampered = ledger.toJSON();
  tampered.splice(1, 1);
  const check = await EvidenceLedger.verify(tampered);
  assert.equal(check.ok, false);
});

test('digest of the same evidence is stable, and different evidence is not', async () => {
  const a = await digestOf([{ source: 'orders', status: 'found' }]);
  const b = await digestOf([{ status: 'found', source: 'orders' }]);
  const c = await digestOf([{ source: 'orders', status: 'absent' }]);
  assert.equal(a, b);
  assert.notEqual(a, c);
});
