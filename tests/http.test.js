import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { httpSandbox } from '../src/adapters/http.js';
import { verifyClaim } from '../src/sentinel/verify.js';
import { reconcile } from '../src/sentinel/reconcile.js';

const SERVER = fileURLToPath(new URL('../bin/mock-world.js', import.meta.url));
const PORT = 8977;
const BASE = `http://127.0.0.1:${PORT}`;

async function startWorld() {
  const child = spawn(process.execPath, [SERVER, '--port', String(PORT), '--scenario', 'timeout-after-commit'], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock world did not start')), 8000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (chunk.includes('mock world on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => reject(new Error(`mock world exited early: ${code}`)));
  });
  return child;
}

test('the verifier works against a real HTTP service, not just the in-process sandbox', async () => {
  const world = await startWorld();
  try {
    const health = await (await fetch(`${BASE}/`)).json();
    assert.equal(health.scenario, 'timeout-after-commit');

    const order = await (await fetch(`${BASE}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'CC-HTTP-1', sku: 'SKU-LAMP-01', qty: 1, amount: 49000 }),
    })).json();
    assert.equal(order.ok, true);

    // The capture lands, the gateway gives up. Over the wire this is a 504.
    const timeout = await fetch(`${BASE}/payments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order_ref: order.order_id, amount: 49000, ref: 'CC-HTTP-1-pay' }),
    });
    assert.equal(timeout.status, 504);

    const claim = {
      id: 'CC-HTTP-1',
      at: Date.now() - 1000,
      action: 'charge',
      ref: 'CC-HTTP-1-pay',
      order_ref: order.order_id,
      expected: { payment: 'captured', amount: 49000 },
      agent: { state: 'reported_failure', reported: 'Payment failed — retrying.' },
    };

    const result = await verifyClaim(claim, httpSandbox(BASE), { sleep: async () => {} });
    assert.equal(result.verdict, 'verified');
    assert.ok(result.corroborating_sources.includes('payments'));
    const plan = reconcile(claim, result);
    assert.equal(plan.decision, 'adopt');
    assert.equal(plan.safe_to_retry, false);
  } finally {
    world.kill();
  }
});

test('an unreachable source degrades to inconclusive over HTTP, never to a retry', async () => {
  const sandbox = httpSandbox('http://127.0.0.1:9', { timeoutMs: 500 });
  const claim = {
    id: 'CC-HTTP-2',
    at: Date.now(),
    action: 'place_order',
    ref: 'CC-HTTP-2',
    expected: { order: 'created', amount: 49000 },
    agent: { state: 'reported_success', reported: 'done' },
  };
  const result = await verifyClaim(claim, sandbox, { sleep: async () => {}, maxPolls: 1 });
  assert.equal(result.verdict, 'inconclusive');
  assert.equal(reconcile(claim, result).safe_to_retry, false);
});

test('the MCP server can verify against a live service over HTTP', async () => {
  const { callTool } = await import('../bin/mcp.js');
  const world = await startWorld();
  try {
    await fetch(`${BASE}/admin/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scenario: 'duplicate-charge' }) });
    const out = await callTool('countercheck_verify_http', { base_url: BASE, scenario_id: 'duplicate-charge', max_polls: 2 });
    assert.equal(out.verdict, 'duplicated');
    assert.equal(out.plan.decision, 'compensate');
    assert.equal(out.plan.requires_human_approval, true);
  } finally {
    world.kill();
  }
});
