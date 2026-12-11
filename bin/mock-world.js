#!/usr/bin/env node
// The reference service: the sandbox merchant exposed over HTTP, implementing
// the observation contract in src/adapters/http.js.
//
//   node bin/mock-world.js --port 8787 --scenario duplicate-charge
//
//   POST /admin/reset  {"scenario":"timeout-after-commit"}
//   POST /admin/faults {"placeOrder":"ghost_success"}
//   POST /orders       {"ref":"CC-1","sku":"SKU-LAMP-01","qty":1,"amount":49000}
//   POST /payments     {"order_ref":"ord_0001","amount":49000,"ref":"CC-1-pay"}
//   POST /refunds      {"payment_id":"pay_0002","amount":49000,"ref":"CC-1-refund"}
//   GET  /observe/*    read-only sources used by the verifier
//
// Standard library only. This is the process a judge can start and then point
// the MCP server or the CLI at.

import { createServer } from 'node:http';

import { VirtualClock } from '../src/core/clock.js';
import { Sandbox } from '../src/world/sandbox.js';
import { getScenario, SCENARIOS } from '../src/scenarios/index.js';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
}

const port = Number(arg('port', 8787));
let currentScenario = arg('scenario', 'honest-path');
let sandbox = buildSandbox(currentScenario);

function buildSandbox(id) {
  const scenario = getScenario(id);
  const built = scenario.build({ clock: new VirtualClock() });
  return built.sandbox;
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('body is not JSON');
  }
}

function handleFault(err, res) {
  const status = err.code === 'CLIENT_TIMEOUT' ? 504 : err.code === 'SERVICE_UNAVAILABLE' ? 503 : err.code === 'NOT_FOUND' ? 404 : 500;
  json(res, status, { ok: false, error: { code: err.code ?? 'ERROR', message: err.message } });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  const route = `${req.method} ${url.pathname}`;

  try {
    if (route === 'GET /') {
      return json(res, 200, {
        service: 'countercheck mock world',
        scenario: currentScenario,
        scenarios: SCENARIOS.map((s) => s.id),
        routes: ['POST /admin/reset', 'POST /admin/faults', 'POST /orders', 'POST /payments', 'POST /refunds', 'GET /observe/orders', 'GET /observe/payments', 'GET /observe/fulfillment', 'GET /observe/messages', 'GET /intents'],
      });
    }

    if (route === 'POST /admin/reset') {
      const body = await readBody(req);
      currentScenario = body.scenario ?? currentScenario;
      sandbox = buildSandbox(currentScenario);
      return json(res, 200, { ok: true, scenario: currentScenario });
    }

    if (route === 'POST /admin/faults') {
      const body = await readBody(req);
      sandbox.faults = { ...sandbox.faults, ...body };
      return json(res, 200, { ok: true, faults: sandbox.faults });
    }

    if (route === 'POST /orders') {
      const body = await readBody(req);
      return json(res, 200, sandbox.placeOrder(body));
    }

    if (route === 'POST /payments') {
      const body = await readBody(req);
      return json(res, 200, sandbox.charge(body));
    }

    if (route === 'POST /refunds') {
      const body = await readBody(req);
      return json(res, 200, sandbox.refund(body));
    }

    if (route === 'GET /observe/orders') {
      return json(res, 200, sandbox.observeOrders({ ref: url.searchParams.get('ref') ?? '' }));
    }
    if (route === 'GET /observe/payments') {
      return json(res, 200, sandbox.observePayments({ order_ref: url.searchParams.get('order_ref') ?? '' }));
    }
    if (route === 'GET /observe/fulfillment') {
      return json(res, 200, sandbox.observeFulfillment({ order_ref: url.searchParams.get('order_ref') ?? '' }));
    }
    if (route === 'GET /observe/messages') {
      return json(res, 200, sandbox.observeMessages({ order_ref: url.searchParams.get('order_ref') ?? '' }));
    }
    if (route === 'GET /intents') {
      return json(res, 200, { intents: sandbox.intents });
    }

    return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `no route ${route}` } });
  } catch (err) {
    return handleFault(err, res);
  }
});

server.listen(port, () => {
  process.stdout.write(`countercheck mock world on http://localhost:${port} (scenario: ${currentScenario})\n`);
});
