// The sandbox is a small, deterministic merchant: an order service, a payment
// ledger, a fulfillment feed and a message outbox. It exists so that a
// verification verdict can be checked against ground truth, and so that the
// failure modes agents actually hit (a 200 that wrote nothing, a timeout after
// the money moved, a duplicate charge, a decline dressed up as success) can be
// replayed on demand instead of imagined.
//
// It is deliberately not a mock of *your* system: `src/adapters/http.js`
// speaks the same observation contract over HTTP, and `bin/mock-world.js`
// serves this sandbox so the MCP server and the CLI can talk to it over the
// wire like a real deployment.

import { VirtualClock } from '../core/clock.js';

export const SOURCE_LAG_DEFAULT = { orders: 0, payments: 0, fulfillment: 0, messages: 0 };

const SOURCE_COLLECTION = { orders: 'orders', payments: 'payments', fulfillment: 'fulfillments', messages: 'messages' };

export class Sandbox {
  constructor({
    clock = new VirtualClock(),
    lag = {},
    faults = {},
    fulfillmentOnCapture = 'shipped',
    seed = {},
  } = {}) {
    this.clock = clock;
    this.lag = { ...SOURCE_LAG_DEFAULT, ...lag };
    this.faults = { placeOrder: 'none', charge: 'none', refund: 'none', cancel: 'none', ...faults };
    this.fulfillmentOnCapture = fulfillmentOnCapture;
    this.orders = [];
    this.payments = [];
    this.fulfillments = [];
    this.messages = [];
    this.intents = [];
    this.seq = 0;
    if (seed.orders) this.orders.push(...seed.orders);
    if (seed.payments) this.payments.push(...seed.payments);
    if (seed.fulfillments) this.fulfillments.push(...seed.fulfillments);
    if (seed.messages) this.messages.push(...seed.messages);
    if (seed.seq) this.seq = seed.seq;
  }

  nextId(prefix) {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(4, '0')}`;
  }

  logIntent(op, detail) {
    const entry = { seq: this.intents.length + 1, op, at: this.clock.now(), at_iso: this.clock.iso(), ...detail };
    this.intents.push(entry);
    return entry;
  }

  // ---------------------------------------------------------------- writes

  placeOrder({ ref, sku, qty = 1, amount }) {
    const fault = this.faults.placeOrder;
    this.logIntent('place_order', { ref, sku, qty, amount, fault });

    if (fault === 'error_before_commit') {
      throw faultError('SERVICE_UNAVAILABLE', 'order service returned 503 before writing anything');
    }
    if (fault === 'ghost_success') {
      // The classic one: the handler catches its own exception, returns 200,
      // and the order was never written. The response even carries an id.
      return { http_status: 200, ok: true, order_id: this.nextId('ord'), status: 'created' };
    }

    const existing = this.orders.find((o) => o.ref === ref);
    if (existing) {
      return { http_status: 200, ok: true, order_id: existing.id, status: 'created', deduped: true };
    }

    const order = {
      id: this.nextId('ord'),
      ref,
      sku,
      qty,
      amount,
      status: 'created',
      created_at: this.clock.now(),
    };
    this.orders.push(order);
    this.fulfillments.push({ order_ref: order.id, status: 'queued', updated_at: this.clock.now() });
    this.messages.push({
      id: this.nextId('msg'),
      order_ref: order.id,
      kind: 'order_confirmation',
      body: `Order ${order.id} confirmed (${sku} × ${qty})`,
      created_at: this.clock.now(),
    });

    if (fault === 'timeout_after_commit') {
      throw faultError('CLIENT_TIMEOUT', 'gateway timed out after the order was committed');
    }
    return { http_status: 200, ok: true, order_id: order.id, status: 'created' };
  }

  charge({ order_ref, amount, ref }) {
    const fault = this.faults.charge;
    this.logIntent('charge', { order_ref, amount, ref, fault });

    if (fault === 'error_before_commit') {
      throw faultError('SERVICE_UNAVAILABLE', 'payment service returned 503 before authorizing');
    }
    if (fault === 'ghost_success') {
      return { http_status: 200, ok: true, payment_id: this.nextId('pay'), status: 'captured' };
    }
    if (fault === 'duplicate_on_retry') {
      const prior = this.payments.find((p) => p.ref === ref && p.status === 'captured');
      if (prior) {
        const extra = {
          id: this.nextId('pay'),
          order_ref,
          ref: `${ref}:psp-dup`,
          amount,
          status: 'captured',
          created_at: this.clock.now(),
        };
        this.payments.push(extra);
        return { http_status: 200, ok: true, payment_id: extra.id, status: 'captured', duplicated: true };
      }
    }

    const existing = this.payments.find((p) => p.ref === ref);
    if (existing) {
      return { http_status: 200, ok: true, payment_id: existing.id, status: existing.status, deduped: true };
    }

    if (fault === 'decline') {
      const declined = {
        id: this.nextId('pay'),
        order_ref,
        ref,
        amount,
        status: 'declined',
        decline_code: 'insufficient_funds',
        created_at: this.clock.now(),
      };
      this.payments.push(declined);
      // The trap: HTTP 200 with a business-level decline in the body.
      return { http_status: 200, ok: true, payment_id: declined.id, status: 'declined', decline_code: 'insufficient_funds' };
    }

    const payment = {
      id: this.nextId('pay'),
      order_ref,
      ref,
      amount,
      status: 'captured',
      psp_ref: `psp_${this.seq + 1}`,
      created_at: this.clock.now(),
    };
    this.payments.push(payment);
    if (this.fulfillmentOnCapture !== 'none') {
      const f = this.fulfillments.find((x) => x.order_ref === order_ref);
      if (f) {
        f.status = this.fulfillmentOnCapture;
        f.updated_at = this.clock.now();
      }
    }
    this.messages.push({
      id: this.nextId('msg'),
      order_ref,
      kind: 'payment_receipt',
      body: `Payment ${payment.id} captured for ${amount} KRW`,
      created_at: this.clock.now(),
    });

    if (fault === 'timeout_after_commit') {
      throw faultError('CLIENT_TIMEOUT', 'gateway timed out after the payment was captured');
    }
    return { http_status: 200, ok: true, payment_id: payment.id, status: 'captured' };
  }

  refund({ payment_id, amount, ref }) {
    this.logIntent('refund', { payment_id, amount, ref, fault: this.faults.refund });
    if (this.faults.refund === 'error_before_commit') {
      throw faultError('SERVICE_UNAVAILABLE', 'refund service returned 503');
    }
    const payment = this.payments.find((p) => p.id === payment_id);
    if (!payment) throw faultError('NOT_FOUND', `no payment ${payment_id}`);
    payment.status = 'refunded';
    payment.refunded_at = this.clock.now();
    this.messages.push({
      id: this.nextId('msg'),
      order_ref: payment.order_ref,
      kind: 'refund_receipt',
      body: `Payment ${payment.id} refunded (${amount ?? payment.amount} KRW)`,
      created_at: this.clock.now(),
    });
    return { http_status: 200, ok: true, refunded: payment.id, status: 'refunded' };
  }

  cancel({ order_ref, ref }) {
    this.logIntent('cancel', { order_ref, ref, fault: this.faults.cancel });
    const order = this.orders.find((o) => o.id === order_ref);
    if (!order) throw faultError('NOT_FOUND', `no order ${order_ref}`);
    order.status = 'cancelled';
    order.cancelled_at = this.clock.now();
    return { http_status: 200, ok: true, order_id: order.id, status: 'cancelled' };
  }

  // ----------------------------------------------------------- observations
  //
  // `consistent_through` is the point in time this source is known to reflect.
  // Absence is only evidence if it is absent *as of* a time at or after the
  // write we claim to have made; before that it is merely "not visible yet".

  observeOrders({ ref }) {
    return this.observe('orders', (records, cut) =>
      records
        .filter((o) => o.ref === ref && o.created_at <= cut)
        .map((o) => ({ id: o.id, ref: o.ref, status: o.status, sku: o.sku, qty: o.qty, amount: o.amount, created_at: o.created_at })),
    );
  }

  observePayments({ order_ref }) {
    return this.observe('payments', (records, cut) =>
      records
        .filter((p) => p.order_ref === order_ref && p.created_at <= cut)
        .map((p) => ({
          id: p.id,
          order_ref: p.order_ref,
          status: p.status,
          amount: p.amount,
          decline_code: p.decline_code ?? null,
          created_at: p.created_at,
        })),
    );
  }

  observeFulfillment({ order_ref }) {
    return this.observe('fulfillment', (records, cut) => {
      const hit = records.filter((f) => f.order_ref === order_ref && f.updated_at <= cut);
      return hit.slice(-1).map((f) => ({ order_ref: f.order_ref, status: f.status, updated_at: f.updated_at }));
    });
  }

  observeMessages({ order_ref }) {
    return this.observe('messages', (records, cut) =>
      records
        .filter((m) => m.order_ref === order_ref && m.created_at <= cut)
        .map((m) => ({ id: m.id, kind: m.kind, body: m.body, created_at: m.created_at })),
    );
  }

  observe(source, project) {
    const at = this.clock.now();
    const consistentThrough = at - (this.lag[source] ?? 0);
    if (this.faults[`observe:${source}`] === 'unavailable') {
      return {
        source,
        status: 'unavailable',
        observed_at: at,
        consistent_through: consistentThrough,
        records: [],
        reason: `${source} source returned 503`,
      };
    }
    const records = project(this[SOURCE_COLLECTION[source] ?? source], consistentThrough);
    return {
      source,
      status: records.length > 0 ? 'found' : 'absent',
      observed_at: at,
      consistent_through: consistentThrough,
      records,
    };
  }
}

export function faultError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
