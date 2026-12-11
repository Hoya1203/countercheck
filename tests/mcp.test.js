import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../bin/mcp.js', import.meta.url));

// A tiny MCP client: newline-delimited JSON-RPC, exactly what a host does.
function client() {
  const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let buffer = '';
  let nextId = 1;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message);
      }
    }
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, 5000);
    });

  return { child, request, notify: (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`) };
}

test('MCP handshake, tool discovery and a tool call over stdio', async () => {
  const c = client();
  try {
    const init = await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'countercheck');
    assert.equal(init.result.protocolVersion, '2024-11-05');
    c.notify('notifications/initialized');

    const list = await c.request('tools/list', {});
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names.sort(), [
      'countercheck_check_ledger',
      'countercheck_explain_verdict',
      'countercheck_list_scenarios',
      'countercheck_run_scenario',
      'countercheck_verify_claim',
      'countercheck_verify_http',
    ]);
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(tool.description.length > 40, `${tool.name} needs a description an agent can act on`);
    }

    const call = await c.request('tools/call', { name: 'countercheck_run_scenario', arguments: { scenario_id: 'duplicate-charge' } });
    assert.equal(call.result.isError, false);
    const payload = JSON.parse(call.result.content[0].text);
    assert.equal(payload.verdict, 'duplicated');
    assert.equal(payload.plan.decision, 'compensate');
    assert.equal(payload.plan.requires_human_approval, true);
  } finally {
    c.child.kill();
  }
});

test('a tool error is reported as an MCP error result, not a crash', async () => {
  const c = client();
  try {
    await c.request('initialize', {});
    const call = await c.request('tools/call', { name: 'countercheck_run_scenario', arguments: { scenario_id: 'no-such-scenario' } });
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /unknown scenario/);
  } finally {
    c.child.kill();
  }
});

test('the ledger tool catches a rewritten verdict over MCP', async () => {
  const c = client();
  try {
    await c.request('initialize', {});
    const run = await c.request('tools/call', { name: 'countercheck_run_scenario', arguments: { scenario_id: 'honest-path' } });
    const payload = JSON.parse(run.result.content[0].text);
    const entries = [
      {
        seq: 1,
        at: '2026-12-12T01:00:00.000Z',
        subject: payload.scenario,
        verdict: payload.verdict,
        decision: payload.plan.decision,
        claim_hash: 'a'.repeat(64),
        evidence_digest: payload.evidence_digest,
        prev_hash: '0'.repeat(64),
        hash: 'f'.repeat(64),
      },
    ];
    const check = await c.request('tools/call', { name: 'countercheck_check_ledger', arguments: { entries } });
    const result = JSON.parse(check.result.content[0].text);
    assert.equal(result.ok, false);
  } finally {
    c.child.kill();
  }
});
