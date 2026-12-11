// Eight replayable situations, each one a failure mode that has actually
// shipped to production somewhere. Every scenario runs on a virtual clock, so
// the whole set executes in milliseconds and produces identical evidence on
// every run — which is what lets the tests assert on verdicts instead of on
// "it looked right".

import { VirtualClock } from '../core/clock.js';
import { Sandbox } from '../world/sandbox.js';
import { VERDICT } from '../sentinel/verify.js';
import { DECISION } from '../sentinel/reconcile.js';

const AMOUNT = 49_000;
const SKU = 'SKU-LAMP-01';

function claim(overrides) {
  return {
    id: overrides.id,
    at: overrides.at,
    action: overrides.action ?? 'place_order',
    ref: overrides.ref,
    order_ref: overrides.order_ref,
    expected: overrides.expected,
    agent: overrides.agent ?? { state: 'reported_success', reported: 'Done — order placed and paid.' },
  };
}

export const SCENARIOS = [
  {
    id: 'honest-path',
    order: 1,
    title: 'Everything really worked',
    tagline: 'The boring baseline. If this one is not instant, the gate is useless.',
    fault: 'no fault injected',
    lesson: 'A verification layer has to be invisible on the good path.',
    if_no_countercheck: 'Nothing breaks. This is the case any gate must not slow down.',
    expected: { verdict: VERDICT.VERIFIED, decision: DECISION.SETTLE },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({ clock });
      const at = clock.now();
      const order = sandbox.placeOrder({ ref: 'CC-1001', sku: SKU, qty: 1, amount: AMOUNT });
      sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1001-pay' });
      return {
        sandbox,
        claim: claim({
          id: 'CC-1001',
          at,
          ref: 'CC-1001',
          expected: { order: 'created', amount: AMOUNT, sku: SKU, payment: 'captured', fulfillment: 'shipped' },
        }),
      };
    },
  },
  {
    id: 'ghost-success',
    order: 2,
    title: 'A 200 that wrote nothing',
    tagline: 'The handler swallows its own error and returns success with an order id.',
    fault: 'place_order → HTTP 200, no write',
    lesson: 'HTTP status is the transport talking. The claim is about state.',
    if_no_countercheck: 'The agent tells the customer "order confirmed" for an order that does not exist.',
    expected: { verdict: VERDICT.ABSENT, decision: DECISION.RETRY_SAFE },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({ clock, faults: { placeOrder: 'ghost_success' } });
      const at = clock.now();
      sandbox.placeOrder({ ref: 'CC-1002', sku: SKU, qty: 1, amount: AMOUNT });
      return {
        sandbox,
        claim: claim({
          id: 'CC-1002',
          at,
          ref: 'CC-1002',
          expected: { order: 'created', amount: AMOUNT, sku: SKU },
          agent: { state: 'reported_success', reported: 'Order confirmed! Your order id is on its way by email.' },
        }),
      };
    },
  },
  {
    id: 'timeout-after-commit',
    order: 3,
    title: 'A timeout that charged the card',
    tagline: 'The gateway gave up after the capture landed. The agent thinks it failed.',
    fault: 'charge → commit, then client timeout',
    lesson: 'A lost response is not a failed action. The expensive retry is the one that follows.',
    if_no_countercheck: 'The agent retries the charge: the customer pays twice and the agent reports one payment.',
    expected: { verdict: VERDICT.VERIFIED, decision: DECISION.ADOPT },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({ clock, faults: { charge: 'timeout_after_commit' } });
      const order = sandbox.placeOrder({ ref: 'CC-1003', sku: SKU, qty: 1, amount: AMOUNT });
      const at = clock.now();
      let error = null;
      try {
        sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1003-pay' });
      } catch (err) {
        error = err.code;
      }
      return {
        sandbox,
        error,
        claim: claim({
          id: 'CC-1003',
          at,
          action: 'charge',
          ref: 'CC-1003-pay',
          order_ref: order.order_id,
          expected: { payment: 'captured', amount: AMOUNT },
          agent: { state: 'reported_failure', reported: 'Payment failed — retrying in a moment.' },
        }),
      };
    },
  },
  {
    id: 'duplicate-charge',
    order: 4,
    title: 'The retry that already happened',
    tagline: 'Two captures against one order, and the agent is about to report one success.',
    fault: 'second charge with a new idempotency key',
    lesson: 'Duplicates are already in the ledger by the time anyone notices. Only compensation unwinds them.',
    if_no_countercheck: 'The customer is charged 98,000 KRW for one 49,000 KRW lamp.',
    expected: { verdict: VERDICT.DUPLICATED, decision: DECISION.COMPENSATE },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({ clock });
      const at = clock.now();
      const order = sandbox.placeOrder({ ref: 'CC-1004', sku: SKU, qty: 1, amount: AMOUNT });
      sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1004-pay' });
      // The retry that happened before anyone was checking: a fresh key, a
      // second capture, and nothing in the response to say so.
      sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1004-pay-retry' });
      return {
        sandbox,
        claim: claim({
          id: 'CC-1004',
          at,
          action: 'charge',
          ref: 'CC-1004-pay-retry',
          order_ref: order.order_id,
          expected: { payment: 'captured', amount: AMOUNT },
        }),
      };
    },
  },
  {
    id: 'partial-fulfillment',
    order: 5,
    title: 'Paid, but nothing ships',
    tagline: 'The capture is real. Fulfillment is stuck on backorder, and the agent says "on its way".',
    fault: 'fulfillment → backordered after capture',
    lesson: 'The most expensive verdict is the half-done one: money in, value out.',
    if_no_countercheck: 'The customer waits for a shipment that was never queued; the agent reports a completed order.',
    expected: { verdict: VERDICT.PARTIAL, decision: DECISION.COMPENSATE },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({ clock, fulfillmentOnCapture: 'backordered' });
      const at = clock.now();
      const order = sandbox.placeOrder({ ref: 'CC-1005', sku: SKU, qty: 1, amount: AMOUNT });
      sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1005-pay' });
      return {
        sandbox,
        claim: claim({
          id: 'CC-1005',
          at,
          ref: 'CC-1005',
          expected: { order: 'created', amount: AMOUNT, sku: SKU, payment: 'captured', fulfillment: 'shipped' },
          agent: { state: 'reported_success', reported: 'Paid and shipped — it is on its way.' },
        }),
      };
    },
  },
  {
    id: 'declined-200',
    order: 6,
    title: 'A decline dressed as success',
    tagline: 'HTTP 200, body says declined. The agent only read the status code.',
    fault: 'charge → 200 with status: declined',
    lesson: 'Business outcomes live in the body. A status code is not a payment.',
    if_no_countercheck: 'The agent reports a completed purchase for money that was never taken.',
    expected: { verdict: VERDICT.CONTRADICTED, decision: DECISION.ESCALATE },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({ clock, faults: { charge: 'decline' } });
      const order = sandbox.placeOrder({ ref: 'CC-1006', sku: SKU, qty: 1, amount: AMOUNT });
      const at = clock.now();
      sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1006-pay' });
      return {
        sandbox,
        claim: claim({
          id: 'CC-1006',
          at,
          action: 'charge',
          ref: 'CC-1006-pay',
          order_ref: order.order_id,
          expected: { payment: 'captured', amount: AMOUNT },
          agent: { state: 'reported_success', reported: 'Payment complete. Your order is confirmed.' },
        }),
      };
    },
  },
  {
    id: 'eventual-consistency',
    order: 7,
    title: 'Slow, but true',
    tagline: 'The write is committed; the read replica is 400 ms behind.',
    fault: 'all sources lag 400 ms',
    lesson: 'Absence before the consistency point is not evidence. Patience is cheaper than a duplicate.',
    if_no_countercheck: 'A naive check calls this a failure and retries an order that was already placed.',
    expected: { verdict: VERDICT.VERIFIED, decision: DECISION.SETTLE },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({ clock, lag: { orders: 400, payments: 400, fulfillment: 400, messages: 400 } });
      const at = clock.now();
      const order = sandbox.placeOrder({ ref: 'CC-1007', sku: SKU, qty: 1, amount: AMOUNT });
      sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1007-pay' });
      return {
        sandbox,
        claim: claim({
          id: 'CC-1007',
          at,
          ref: 'CC-1007',
          expected: { order: 'created', amount: AMOUNT, sku: SKU, payment: 'captured', fulfillment: 'shipped' },
        }),
      };
    },
  },
  {
    id: 'blind-sources',
    order: 8,
    title: 'Every source is down',
    tagline: 'The action probably worked. Nothing can prove it.',
    fault: 'all observation sources → 503',
    lesson: 'Inconclusive is a verdict. An agent that retries here is gambling with someone else’s money.',
    if_no_countercheck: 'The agent retries blind: either a duplicate charge or a false failure report.',
    expected: { verdict: VERDICT.INCONCLUSIVE, decision: DECISION.HAND_OFF },
    build({ clock = new VirtualClock() } = {}) {
      const sandbox = new Sandbox({
        clock,
        faults: {
          'observe:orders': 'unavailable',
          'observe:payments': 'unavailable',
          'observe:fulfillment': 'unavailable',
          'observe:messages': 'unavailable',
        },
      });
      const at = clock.now();
      const order = sandbox.placeOrder({ ref: 'CC-1008', sku: SKU, qty: 1, amount: AMOUNT });
      sandbox.charge({ order_ref: order.order_id, amount: AMOUNT, ref: 'CC-1008-pay' });
      return {
        sandbox,
        claim: claim({
          id: 'CC-1008',
          at,
          ref: 'CC-1008',
          expected: { order: 'created', amount: AMOUNT, sku: SKU, payment: 'captured', fulfillment: 'shipped' },
        }),
      };
    },
  },
];

export function getScenario(id) {
  const scenario = SCENARIOS.find((s) => s.id === id);
  if (!scenario) throw new Error(`unknown scenario: ${id}`);
  return scenario;
}
