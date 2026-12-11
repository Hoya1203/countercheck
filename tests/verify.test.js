import test from 'node:test';
import assert from 'node:assert/strict';

import { VirtualClock } from '../src/core/clock.js';
import { Sandbox } from '../src/world/sandbox.js';
import { verifyClaim, VERDICT } from '../src/sentinel/verify.js';
import { reconcile, DECISION } from '../src/sentinel/reconcile.js';

const AMOUNT = 49_000;

function baseClaim(overrides = {}) {
  return {
    id: 'T-1',
    at: 0,
    action: 'place_order',
    ref: 'T-1',
    expected: { order: 'created', amount: AMOUNT },
    agent: { state: 'reported_success', reported: 'done' },
    ...overrides,
  };
}

test('absence before the consistency point is not treated as absence', async () => {
  const clock = new VirtualClock();
  const sandbox = new Sandbox({ clock, lag: { orders: 1000, payments: 1000, fulfillment: 1000, messages: 1000 } });
  const at = clock.now();
  sandbox.placeOrder({ ref: 'T-2', sku: 'X', qty: 1, amount: AMOUNT });
  const result = await verifyClaim({ ...baseClaim({ id: 'T-2', ref: 'T-2', at }) }, sandbox);
  assert.equal(result.verdict, VERDICT.VERIFIED);
  assert.ok(result.polls > 1, 'it had to wait for the replica');
});

test('nothing readable means inconclusive, and inconclusive never retries', async () => {
  const sandbox = new Sandbox({
    faults: { 'observe:orders': 'unavailable', 'observe:payments': 'unavailable', 'observe:fulfillment': 'unavailable', 'observe:messages': 'unavailable' },
  });
  const at = sandbox.clock.now();
  sandbox.placeOrder({ ref: 'T-3', sku: 'X', qty: 1, amount: AMOUNT });
  const claim = baseClaim({ id: 'T-3', ref: 'T-3', at });
  const result = await verifyClaim(claim, sandbox);
  const plan = reconcile(claim, result);
  assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
  assert.equal(plan.decision, DECISION.HAND_OFF);
  assert.equal(plan.safe_to_retry, false);
});

test('a single readable source is not enough: verified_degraded hands off instead of declaring done', async () => {
  const sandbox = new Sandbox({
    faults: { 'observe:payments': 'unavailable', 'observe:fulfillment': 'unavailable', 'observe:messages': 'unavailable' },
  });
  const at = sandbox.clock.now();
  sandbox.placeOrder({ ref: 'T-4', sku: 'X', qty: 1, amount: AMOUNT });
  const claim = baseClaim({ id: 'T-4', ref: 'T-4', at, expected: { order: 'created', amount: AMOUNT } });
  const result = await verifyClaim(claim, sandbox);
  const plan = reconcile(claim, result);
  assert.equal(result.verdict, VERDICT.VERIFIED_DEGRADED);
  assert.equal(plan.decision, DECISION.HAND_OFF);
  assert.equal(plan.requires_human_approval, true);
});

test('a required check that no source can answer is inconclusive, not degraded', async () => {
  const sandbox = new Sandbox({
    faults: { 'observe:payments': 'unavailable', 'observe:fulfillment': 'unavailable', 'observe:messages': 'unavailable' },
  });
  const at = sandbox.clock.now();
  sandbox.placeOrder({ ref: 'T-4b', sku: 'X', qty: 1, amount: AMOUNT });
  const claim = baseClaim({ id: 'T-4b', ref: 'T-4b', at, expected: { order: 'created', amount: AMOUNT, payment: 'captured' } });
  const result = await verifyClaim(claim, sandbox);
  assert.equal(result.verdict, VERDICT.INCONCLUSIVE);
  assert.equal(reconcile(claim, result).safe_to_retry, false);
});

test('a wrong amount in the order service contradicts the claim', async () => {
  const sandbox = new Sandbox();
  const at = sandbox.clock.now();
  sandbox.placeOrder({ ref: 'T-5', sku: 'X', qty: 1, amount: 30_000 });
  const result = await verifyClaim(baseClaim({ id: 'T-5', ref: 'T-5', at }), sandbox);
  assert.equal(result.verdict, VERDICT.CONTRADICTED);
  assert.ok(result.reasons.some((r) => r.code === 'AMOUNT_MISMATCH'));
});

test('a timeout after commit is adopted, never retried', async () => {
  const sandbox = new Sandbox({ faults: { charge: 'timeout_after_commit' } });
  const order = sandbox.placeOrder({ ref: 'T-6', sku: 'X', qty: 1, amount: AMOUNT });
  const at = sandbox.clock.now();
  assert.throws(() => sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'T-6-pay' }));
  const claim = baseClaim({
    id: 'T-6',
    ref: 'T-6-pay',
    action: 'charge',
    order_ref: order.order_id,
    at,
    expected: { payment: 'captured', amount: AMOUNT },
    agent: { state: 'reported_failure', reported: 'payment failed' },
  });
  const result = await verifyClaim(claim, sandbox);
  const plan = reconcile(claim, result);
  assert.equal(result.verdict, VERDICT.VERIFIED);
  assert.equal(plan.decision, DECISION.ADOPT);
  assert.equal(plan.safe_to_retry, false);
});

test('an unreadable money source is never counted as corroboration', async () => {
  const sandbox = new Sandbox({ faults: { 'observe:payments': 'unavailable' } });
  const at = sandbox.clock.now();
  const order = sandbox.placeOrder({ ref: 'T-7', sku: 'X', qty: 1, amount: AMOUNT });
  sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'T-7-pay' });
  const claim = baseClaim({ id: 'T-7', ref: 'T-7', at, expected: { order: 'created', amount: AMOUNT, payment: 'captured' } });
  const result = await verifyClaim(claim, sandbox);
  assert.ok(!result.corroborating_sources.includes('payments'));
});
