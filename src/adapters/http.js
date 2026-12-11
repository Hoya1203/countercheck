// The deployment seam. Everything in the verifier talks to a "source", and a
// source is four read-only functions. That is the whole contract: point them
// at your own order service, payment ledger, fulfillment feed and outbox, and
// the gate works against your systems instead of the sandbox.
//
// This adapter speaks the reference HTTP contract served by bin/mock-world.js:
//
//   GET /observe/orders?ref=KEY
//   GET /observe/payments?order_ref=ID
//   GET /observe/fulfillment?order_ref=ID
//   GET /observe/messages?order_ref=ID
//
// Every response is {source, status, observed_at, consistent_through, records}.
// `consistent_through` is the part that must not be faked: a source that
// returns absent without saying how current it is cannot be used as evidence.

export function httpSandbox(baseUrl, { timeoutMs = 4000 } = {}) {
  const root = baseUrl.replace(/\/$/, '');

  async function get(path, source) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${root}${path}`, { signal: controller.signal, headers: { accept: 'application/json' } });
      if (!res.ok) {
        return {
          source,
          status: 'unavailable',
          observed_at: Date.now(),
          consistent_through: 0,
          records: [],
          reason: `${source} returned HTTP ${res.status}`,
        };
      }
      const body = await res.json();
      return { source: body.source ?? source, ...body, records: Array.isArray(body.records) ? body.records : [] };
    } catch (err) {
      return {
        source,
        status: 'unavailable',
        observed_at: Date.now(),
        consistent_through: 0,
        records: [],
        reason: err.name === 'AbortError' ? `${source} timed out` : `${source}: ${String(err.message ?? err)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    // A real deployment waits in real time; the verifier only needs a clock
    // that reports now, and the sleep hook it is given below.
    clock: { now: () => Date.now(), advance: (ms) => Date.now() + ms, iso: (at = Date.now()) => new Date(at).toISOString() },
    observeOrders: ({ ref }) => get(`/observe/orders?ref=${encodeURIComponent(ref)}`, 'orders'),
    observePayments: ({ order_ref }) => get(`/observe/payments?order_ref=${encodeURIComponent(order_ref)}`, 'payments'),
    observeFulfillment: ({ order_ref }) => get(`/observe/fulfillment?order_ref=${encodeURIComponent(order_ref)}`, 'fulfillment'),
    observeMessages: ({ order_ref }) => get(`/observe/messages?order_ref=${encodeURIComponent(order_ref)}`, 'messages'),
  };
}

export const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
