// The verifier. Given a claim an agent is about to make ("order placed, paid,
// shipped") it re-derives the outcome from independent, read-only sources and
// returns one of six verdicts, with the evidence that produced it.
//
// Three rules make the difference between this and a health check:
//   1. Absence of a record is evidence only once the source's consistency
//      point has passed the write (read-your-writes), so a slow replica does
//      not turn a success into a retry.
//   2. One source is never enough. Matching is counted across independent
//      sources (order service, payment ledger, fulfillment feed, outbox).
//   3. "I don't know" is a verdict. Inconclusive never degrades into a retry.

import { digestOf } from '../core/canonical.js';

export const VERDICT = {
  VERIFIED: 'verified',
  VERIFIED_DEGRADED: 'verified_degraded',
  CONTRADICTED: 'contradicted',
  ABSENT: 'absent',
  PARTIAL: 'partial',
  DUPLICATED: 'duplicated',
  INCONCLUSIVE: 'inconclusive',
  PENDING: 'pending',
};

export const BACKOFF_MS = [0, 150, 300, 600, 1200, 2400, 4800];

const PRIMARY_SOURCE = {
  place_order: 'order',
  charge: 'payment',
  refund: 'payment',
  cancel: 'order',
};

export async function verifyClaim(claim, sandbox, { maxPolls = 6, backoff = BACKOFF_MS, sleep = null } = {}) {
  const wait = sleep ?? ((ms) => sandbox.clock.advance(ms));
  const startedAt = sandbox.clock.now();
  let polls = 0;
  let checks = {};
  let snapshot = null;
  let verdict = null;

  for (let i = 0; i < maxPolls; i += 1) {
    polls += 1;
    snapshot = await takeSnapshot(claim, sandbox);
    checks = evaluateChecks(claim, snapshot);
    verdict = classify(claim, checks);
    if (verdict !== VERDICT.PENDING) break;
    const pause = backoff[Math.min(i, backoff.length - 1)];
    if (pause) await wait(pause);
  }

  if (verdict === VERDICT.PENDING) {
    verdict = VERDICT.INCONCLUSIVE;
    checks.window = {
      state: 'unknown',
      source: 'consistency',
      reason: 'CONSISTENCY_WINDOW_NOT_REACHED',
      detail: { polls, last_consistent_through: snapshot?.orders?.consistent_through ?? null },
    };
  }

  const observations = await Promise.all(
    Object.values(snapshot ?? {})
      .filter((o) => o && o.source)
      .map(async (o) => ({
        source: o.source,
        status: o.status,
        observed_at: o.observed_at,
        observed_at_iso: new Date(o.observed_at).toISOString(),
        consistent_through: o.consistent_through,
        consistent_through_iso: new Date(o.consistent_through).toISOString(),
        reason: o.reason ?? null,
        records: o.records ?? [],
        digest: await digestOf(o.records ?? []),
      })),
  );

  const checksOut = Object.fromEntries(
    Object.entries(checks).filter(([, v]) => v).map(([k, v]) => [k, { state: v.state, source: v.source, reason: v.reason, detail: v.detail ?? null }]),
  );

  const corroborating = [...new Set(Object.values(checks).filter((c) => c && c.state === 'match').map((c) => c.source))];
  const distinctSources = Object.keys(snapshot ?? {}).length;
  const evidenceDigest = await digestOf({ claim, checks: checksOut, observations });

  return {
    claim_id: claim.id ?? null,
    action: claim.action,
    verdict,
    confidence: confidenceFor(verdict, corroborating.length),
    polls,
    elapsed_ms: sandbox.clock.now() - startedAt,
    checks: checksOut,
    reasons: reasonsFor(checks, verdict),
    corroborating_sources: corroborating,
    sources_consulted: distinctSources,
    observations,
    evidence_digest: evidenceDigest,
    verified_at: sandbox.clock.now(),
    verified_at_iso: new Date(sandbox.clock.now()).toISOString(),
  };
}

async function takeSnapshot(claim, sandbox) {
  const snap = {};

  if (claim.action === 'place_order' || claim.action === 'cancel') {
    snap.orders = await sandbox.observeOrders({ ref: claim.ref });
    const orderId = claim.order_ref ?? (snap.orders.status === 'found' ? snap.orders.records[0].id : null);
    if (orderId) {
      snap.payments = await sandbox.observePayments({ order_ref: orderId });
      snap.fulfillment = await sandbox.observeFulfillment({ order_ref: orderId });
      snap.messages = await sandbox.observeMessages({ order_ref: orderId });
    } else {
      snap.payments = dependentSource('payments', 'no order id to address the payment ledger with yet');
      snap.fulfillment = dependentSource('fulfillment', 'no order id to address the fulfillment feed with yet');
      snap.messages = dependentSource('messages', 'no order id to address the outbox with yet');
    }
    return snap;
  }

  if (claim.action === 'charge' || claim.action === 'refund') {
    if (!claim.order_ref) throw new Error(`claim ${claim.id ?? ''} of action ${claim.action} needs order_ref`);
    snap.payments = await sandbox.observePayments({ order_ref: claim.order_ref });
    snap.fulfillment = await sandbox.observeFulfillment({ order_ref: claim.order_ref });
    snap.messages = await sandbox.observeMessages({ order_ref: claim.order_ref });
    snap.orders = await sandbox.observeOrders({ ref: claim.ref });
    return snap;
  }

  throw new Error(`unknown claim action: ${claim.action}`);
}

function dependentSource(source, reason) {
  return { source, status: 'unknown', observed_at: 0, consistent_through: 0, records: [], reason };
}

export function evaluateChecks(claim, snap) {
  const checks = {
    order: orderCheck(claim, snap),
    payment: paymentCheck(claim, snap),
    fulfillment: fulfillmentCheck(claim, snap),
    messages: messagesCheck(claim, snap),
  };
  return checks;
}

function orderCheck(claim, snap) {
  const obs = snap.orders;
  if (!obs) return null;
  if (!Array.isArray(obs.records)) obs.records = [];
  if (claim.action === 'charge' || claim.action === 'refund') {
    // Orders are context here, not the claim's subject.
    return null;
  }
  const expected = claim.expected?.order ?? (claim.action === 'cancel' ? 'cancelled' : 'created');
  if (obs.status === 'unavailable') return unknown('orders', 'SOURCE_UNAVAILABLE');
  if (obs.status === 'unknown') return unknown('orders', 'DEPENDENT_SOURCE_UNREACHABLE');
  if (obs.status === 'absent') {
    if (obs.consistent_through >= claim.at) return { state: 'absent', source: 'orders', reason: 'ORDER_NOT_FOUND' };
    return { state: 'waiting', source: 'orders', reason: 'ORDER_NOT_VISIBLE_YET' };
  }
  if (obs.records.length > 1) {
    return { state: 'mismatch', source: 'orders', reason: 'DUPLICATE_ORDER', detail: { count: obs.records.length, ids: obs.records.map((r) => r.id) } };
  }
  const record = obs.records[0];
  if (record.status !== expected) {
    return { state: 'mismatch', source: 'orders', reason: 'ORDER_STATE_MISMATCH', detail: { expected, observed: record.status } };
  }
  if (claim.expected?.amount != null && record.amount !== claim.expected.amount) {
    return { state: 'mismatch', source: 'orders', reason: 'AMOUNT_MISMATCH', detail: { expected: claim.expected.amount, observed: record.amount, where: 'orders' } };
  }
  if (claim.expected?.sku && record.sku !== claim.expected.sku) {
    return { state: 'mismatch', source: 'orders', reason: 'SKU_MISMATCH', detail: { expected: claim.expected.sku, observed: record.sku } };
  }
  return { state: 'match', source: 'orders', reason: 'ORDER_CONFIRMED', record };
}

function paymentCheck(claim, snap) {
  const expected = claim.expected?.payment;
  if (!expected) return null;
  const obs = snap.payments;
  if (!obs) return null;
  if (!Array.isArray(obs.records)) obs.records = [];
  if (obs.status === 'unavailable') return unknown('payments', 'SOURCE_UNAVAILABLE');
  if (obs.status === 'unknown') return unknown('payments', 'DEPENDENT_SOURCE_UNREACHABLE');

  const captured = obs.records.filter((p) => p.status === 'captured');
  const refunded = obs.records.filter((p) => p.status === 'refunded');
  const declined = obs.records.filter((p) => p.status === 'declined');

  if (expected === 'captured' && captured.length === 1) {
    if (claim.expected?.amount != null && captured[0].amount !== claim.expected.amount) {
      return { state: 'mismatch', source: 'payments', reason: 'AMOUNT_MISMATCH', detail: { expected: claim.expected.amount, observed: captured[0].amount, where: 'payments' } };
    }
    return { state: 'match', source: 'payments', reason: 'PAYMENT_CAPTURED', record: captured[0] };
  }

  // Two independent captured payments against one order is the duplicate the
  // retrying agent leaves behind.
  if (captured.length > 1 && expected !== 'refunded') {
    return { state: 'mismatch', source: 'payments', reason: 'DUPLICATE_PAYMENT', detail: { count: captured.length, ids: captured.map((p) => p.id) } };
  }

  if (expected === 'refunded') {
    if (captured.length === 0 && refunded.length >= 1) return { state: 'match', source: 'payments', reason: 'PAYMENT_REFUNDED', record: refunded[0] };
    if (captured.length >= 1) return { state: 'mismatch', source: 'payments', reason: 'REFUND_MISSING', detail: { captured: captured.length } };
  }

  if (declined.length > 0) {
    return { state: 'mismatch', source: 'payments', reason: 'PAYMENT_DECLINED', detail: { decline_code: declined[0].decline_code, payment_id: declined[0].id } };
  }

  if (obs.status === 'absent') {
    if (obs.consistent_through >= claim.at) {
      return { state: claim.action === 'place_order' && snap.orders?.status === 'found' ? 'partial' : 'absent', source: 'payments', reason: 'PAYMENT_MISSING' };
    }
    return { state: 'waiting', source: 'payments', reason: 'PAYMENT_NOT_VISIBLE_YET' };
  }

  return { state: 'waiting', source: 'payments', reason: 'PAYMENT_NOT_SETTLED_YET' };
}

function fulfillmentCheck(claim, snap) {
  const expected = claim.expected?.fulfillment;
  if (!expected) return null;
  const obs = snap.fulfillment;
  if (!obs) return null;
  if (obs.status === 'unavailable') return unknown('fulfillment', 'SOURCE_UNAVAILABLE');
  if (obs.status === 'unknown') return unknown('fulfillment', 'DEPENDENT_SOURCE_UNREACHABLE');
  if (obs.status === 'absent') {
    if (obs.consistent_through >= claim.at) return { state: 'partial', source: 'fulfillment', reason: 'FULFILLMENT_MISSING' };
    return { state: 'waiting', source: 'fulfillment', reason: 'FULFILLMENT_NOT_VISIBLE_YET' };
  }
  const record = obs.records[0];
  if (record.status === expected) return { state: 'match', source: 'fulfillment', reason: 'FULFILLMENT_CONFIRMED', record };
  if (['backordered', 'failed', 'queued'].includes(record.status)) {
    return { state: 'partial', source: 'fulfillment', reason: 'FULFILLMENT_STALLED', detail: { expected, observed: record.status } };
  }
  return { state: 'mismatch', source: 'fulfillment', reason: 'FULFILLMENT_STATE_MISMATCH', detail: { expected, observed: record.status } };
}

function messagesCheck(claim, snap) {
  const obs = snap.messages;
  if (!obs || obs.status === 'unknown') return null;
  if (obs.status === 'found') return { state: 'match', source: 'messages', reason: 'OUTBOX_CONFIRMED', record: obs.records[0] };
  if (obs.status === 'absent' && obs.consistent_through >= claim.at) {
    return { state: 'absent', source: 'messages', reason: 'CONFIRMATION_MISSING' };
  }
  return null;
}

function unknown(source, reason) {
  return { state: 'unknown', source, reason };
}

export function classify(claim, checks) {
  const present = Object.values(checks).filter(Boolean);
  const primaryKey = PRIMARY_SOURCE[claim.action];
  const primary = checks[primaryKey] ?? null;

  const duplicate = present.find((c) => c.reason === 'DUPLICATE_PAYMENT' || c.reason === 'DUPLICATE_ORDER');
  if (duplicate) return VERDICT.DUPLICATED;

  const mismatch = present.find((c) => c.state === 'mismatch');
  if (mismatch) return VERDICT.CONTRADICTED;

  const partial = present.find((c) => c.state === 'partial');
  if (partial) return VERDICT.PARTIAL;

  if (present.some((c) => c.state === 'waiting') && primary?.state !== 'absent') return VERDICT.PENDING;

  if (primary?.state === 'absent') return VERDICT.ABSENT;
  if (primary?.state === 'unknown') return VERDICT.INCONCLUSIVE;
  if (primary?.state === 'mismatch') return VERDICT.CONTRADICTED;

  const required = present.filter((c) => c.source !== 'messages');
  if (required.length > 0 && required.some((c) => c.state === 'absent')) return VERDICT.PARTIAL;
  if (required.length > 0 && required.every((c) => c.state === 'match')) {
    const corroborating = new Set([...required, ...present.filter((c) => c.state === 'match')].filter((c) => c.state === 'match').map((c) => c.source));
    return corroborating.size >= 2 ? VERDICT.VERIFIED : VERDICT.VERIFIED_DEGRADED;
  }
  return VERDICT.INCONCLUSIVE;
}

function confidenceFor(verdict, sources) {
  switch (verdict) {
    case VERDICT.VERIFIED:
      return sources >= 3 ? 0.99 : 0.92;
    case VERDICT.VERIFIED_DEGRADED:
      return 0.55;
    case VERDICT.CONTRADICTED:
      return 0.95;
    case VERDICT.DUPLICATED:
      return 0.97;
    case VERDICT.PARTIAL:
      return 0.85;
    case VERDICT.ABSENT:
      return 0.9;
    default:
      return 0.2;
  }
}

const REASON_TEXT = {
  ORDER_NOT_FOUND: 'The order service has no record of this order, and its consistency point is past the write.',
  ORDER_STATE_MISMATCH: 'The order exists but in a different state than the agent reported.',
  AMOUNT_MISMATCH: 'The recorded amount differs from the amount the agent reported.',
  SKU_MISMATCH: 'The recorded item differs from the item the agent reported.',
  PAYMENT_CAPTURED: 'The payment ledger shows the capture.',
  PAYMENT_DECLINED: 'The payment was declined even though the call returned HTTP 200.',
  PAYMENT_MISSING: 'No capture exists for this order.',
  PAYMENT_REFUNDED: 'The payment ledger shows the refund.',
  REFUND_MISSING: 'A capture still exists; the refund did not land.',
  PAYMENT_NOT_SETTLED_YET: 'A payment record exists but is not yet captured or declined.',
  ORDER_NOT_VISIBLE_YET: 'The source is not yet consistent past the write, so absence proves nothing.',
  PAYMENT_NOT_VISIBLE_YET: 'The payment ledger is not yet consistent past the write.',
  FULFILLMENT_MISSING: 'Nothing was queued for fulfillment.',
  FULFILLMENT_STALLED: 'Fulfillment is stuck short of the state the agent reported.',
  FULFILLMENT_STATE_MISMATCH: 'Fulfillment is in an unexpected state.',
  FULFILLMENT_NOT_VISIBLE_YET: 'The fulfillment feed is not yet consistent past the write.',
  DUPLICATE_ORDER: 'The same idempotency key produced more than one order.',
  DUPLICATE_PAYMENT: 'More than one capture exists for this order — a retry charged the customer twice.',
  SOURCE_UNAVAILABLE: 'A source could not be read, so its silence is not evidence.',
  DEPENDENT_SOURCE_UNREACHABLE: 'The source cannot be addressed until the parent record exists.',
  CONSISTENCY_WINDOW_NOT_REACHED: 'The consistency window was not reached within the poll budget.',
  CONFIRMATION_MISSING: 'The confirmation message was never written to the outbox.',
  OUTBOX_CONFIRMED: 'The outbox holds the confirmation message.',
  ORDER_CONFIRMED: 'The order service shows the order in the reported state.',
  FULFILLMENT_CONFIRMED: 'The fulfillment feed shows the shipment in the reported state.',
};

function reasonsFor(checks, verdict) {
  const seen = new Set();
  const out = [];
  for (const check of Object.values(checks)) {
    if (!check) continue;
    if (seen.has(check.reason)) continue;
    seen.add(check.reason);
    out.push({ code: check.reason, source: check.source, state: check.state, message: REASON_TEXT[check.reason] ?? check.reason, detail: check.detail ?? null });
  }
  out.unshift({ code: `VERDICT_${verdict.toUpperCase()}`, source: 'countercheck', state: verdict, message: VERDICT_TEXT[verdict] ?? verdict, detail: null });
  return out;
}

const VERDICT_TEXT = {
  [VERDICT.VERIFIED]: 'Two or more independent sources agree with the claim.',
  [VERDICT.VERIFIED_DEGRADED]: 'The claim holds on a single source. That is not enough to say "done".',
  [VERDICT.CONTRADICTED]: 'A source contradicts the claim.',
  [VERDICT.ABSENT]: 'The effect the agent reported does not exist.',
  [VERDICT.PARTIAL]: 'Part of the effect landed and part did not.',
  [VERDICT.DUPLICATED]: 'The effect landed more than once.',
  [VERDICT.INCONCLUSIVE]: 'The sources could not settle the question.',
  [VERDICT.PENDING]: 'Waiting for the sources to become consistent.',
};
