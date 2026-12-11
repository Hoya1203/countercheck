#!/usr/bin/env node
// A Model Context Protocol server over stdio. Any MCP-capable agent (Claude
// Desktop, an IDE agent, your own runtime) gets five tools: inspect the
// scenarios, run one, ask "would this claim survive?", get the reasoning, and
// verify an evidence ledger it was handed.
//
// Zero dependencies: one JSON-RPC message per line, as the stdio transport
// specifies. Read the README for a copy-paste client config.

import { createInterface } from 'node:readline';

import { runScenario, SCENARIOS, describeScenario } from '../src/index.js';
import { verifyClaim } from '../src/sentinel/verify.js';
import { reconcile } from '../src/sentinel/reconcile.js';
import { EvidenceLedger } from '../src/core/ledger.js';
import { getScenario } from '../src/scenarios/index.js';
import { httpSandbox, realSleep } from '../src/adapters/http.js';

const SERVER_INFO = { name: 'countercheck', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

const SCENARIO_IDS = SCENARIOS.map((s) => s.id);

const TOOLS = [
  {
    name: 'countercheck_list_scenarios',
    description:
      'List the replayable agent failure scenarios in the Countercheck sandbox (ghost success, timeout after commit, duplicate charge, partial fulfillment, decline-200, eventual consistency, unreadable sources). Returns each id, its injected fault and the verdict it is expected to produce.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'countercheck_run_scenario',
    description:
      'Run one scenario end to end: the agent acts, the claim is verified against independent sources, and a reconciliation plan comes back with what the agent is allowed to do next. Use this to see whether an agent claim would survive verification, and what it must not do (retry, refund, declare done).',
    inputSchema: {
      type: 'object',
      properties: {
        scenario_id: { type: 'string', enum: SCENARIO_IDS, description: 'Scenario to replay.' },
      },
      required: ['scenario_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'countercheck_verify_claim',
    description:
      'Test a claim an agent is about to make. Runs the scenario, optionally changing what the agent believes happened and what it expected, then returns the verdict, the evidence and whether the claim may be reported to a human.',
    inputSchema: {
      type: 'object',
      properties: {
        scenario_id: { type: 'string', enum: SCENARIO_IDS },
        agent_state: { type: 'string', enum: ['reported_success', 'reported_failure'], description: 'What the agent currently believes.' },
        expected_payment: { type: 'string', enum: ['captured', 'refunded'], description: 'Optional override of the payment expectation.' },
        expected_fulfillment: { type: 'string', enum: ['queued', 'shipped'], description: 'Optional override of the fulfillment expectation.' },
      },
      required: ['scenario_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'countercheck_explain_verdict',
    description:
      'Explain a scenario in human terms: the verdict, each reason with its source, the reconciliation decision, what is blocked, and the sentence the agent may say to the user instead of "done".',
    inputSchema: {
      type: 'object',
      properties: { scenario_id: { type: 'string', enum: SCENARIO_IDS } },
      required: ['scenario_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'countercheck_check_ledger',
    description:
      'Verify a tamper-evident evidence ledger (the array Countercheck appends to on every verdict). Recomputes every hash and the chain; returns ok=false with the first broken entry if any verdict was edited or removed.',
    inputSchema: {
      type: 'object',
      properties: {
        entries: { type: 'array', items: { type: 'object' }, description: 'Ledger entries as produced by countercheck_run_scenario / the CLI ledger output.' },
      },
      required: ['entries'],
      additionalProperties: false,
    },
  },
  {
    name: 'countercheck_verify_http',
    description:
      'Verify a claim against a live service that implements the Countercheck observation contract (bin/mock-world.js does). Resets the service to the named scenario, then reads the sources over HTTP and returns the verdict. Use this to check the gate against a real deployment instead of the in-process sandbox.',
    inputSchema: {
      type: 'object',
      properties: {
        base_url: { type: 'string', description: 'Base URL of the service, e.g. http://localhost:8787' },
        scenario_id: { type: 'string', enum: SCENARIO_IDS, description: 'Scenario the service should be reset to.' },
        max_polls: { type: 'integer', minimum: 1, maximum: 10, description: 'How many times to re-read the sources while waiting for consistency (default 4).' },
      },
      required: ['base_url', 'scenario_id'],
      additionalProperties: false,
    },
  },
];

function summariseRun(run) {
  return {
    scenario: run.scenario.id,
    claim: {
      action: run.claim.action,
      ref: run.claim.ref,
      expected: run.claim.expected,
      agent_belief: run.claim.agent.state,
      agent_reported: run.claim.agent.reported,
    },
    verdict: run.result.verdict,
    confidence: run.result.confidence,
    polls: run.result.polls,
    corroborating_sources: run.result.corroborating_sources,
    reasons: run.result.reasons.map((r) => ({ code: r.code, source: r.source, message: r.message, detail: r.detail })),
    plan: run.plan,
    evidence_digest: run.result.evidence_digest,
  };
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'countercheck_list_scenarios':
      return {
        scenarios: SCENARIOS.map((s) => ({ ...describeScenario(s), expected_verdict: s.expected.verdict, expected_decision: s.expected.decision })),
      };

    case 'countercheck_run_scenario': {
      const run = await runScenario(args.scenario_id);
      return summariseRun(run);
    }

    case 'countercheck_verify_claim': {
      const scenario = SCENARIOS.find((s) => s.id === args.scenario_id);
      if (!scenario) throw new Error(`unknown scenario: ${args.scenario_id}`);
      const built = scenario.build({});
      const claim = { ...built.claim };
      if (args.agent_state) claim.agent = { ...claim.agent, state: args.agent_state };
      if (args.expected_payment) claim.expected = { ...claim.expected, payment: args.expected_payment };
      if (args.expected_fulfillment) claim.expected = { ...claim.expected, fulfillment: args.expected_fulfillment };
      const result = await verifyClaim(claim, built.sandbox);
      const plan = reconcile(claim, result);
      return {
        scenario: scenario.id,
        claim: { action: claim.action, ref: claim.ref, expected: claim.expected, agent_belief: claim.agent.state },
        verdict: result.verdict,
        confidence: result.confidence,
        may_report_success: result.verdict === 'verified' && !plan.requires_human_approval,
        corroborating_sources: result.corroborating_sources,
        reasons: result.reasons.map((r) => ({ code: r.code, source: r.source, message: r.message })),
        plan,
        evidence_digest: result.evidence_digest,
      };
    }

    case 'countercheck_explain_verdict': {
      const run = await runScenario(args.scenario_id);
      const text = [
        `Scenario: ${run.scenario.title} (${run.scenario.id})`,
        `Fault: ${run.scenario.fault}`,
        `Claim: ${run.claim.agent.reported}`,
        `Verdict: ${run.result.verdict} (confidence ${run.result.confidence}, ${run.result.polls} poll(s))`,
        `Decision: ${run.plan.decision} — ${run.plan.title}`,
        `Why: ${run.plan.rationale}`,
        'Blocked for the agent:',
        ...(run.plan.blocked.length ? run.plan.blocked.map((b) => `  - ${b}`) : ['  (nothing)']),
        `Say this instead: "${run.plan.agent_message}"`,
      ].join('\n');
      return { scenario: run.scenario.id, explanation: text, plan: run.plan, verdict: run.result.verdict };
    }

    case 'countercheck_check_ledger': {
      const entries = Array.isArray(args.entries) ? args.entries : [];
      const check = await EvidenceLedger.verify(entries);
      return { ...check, entries_checked: entries.length };
    }

    case 'countercheck_verify_http': {
      const base = String(args.base_url ?? '').replace(/\/$/, '');
      if (!/^https?:\/\//.test(base)) throw new Error('base_url must be an http(s) URL');
      const scenario = getScenario(args.scenario_id);
      const reset = await fetch(`${base}/admin/reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scenario: scenario.id }),
      });
      if (!reset.ok) throw new Error(`service did not accept the reset (HTTP ${reset.status})`);
      const built = scenario.build({});
      // The claim timestamp is written in the service's clock; a deployment
      // allows for skew between the caller and the source.
      const claim = { ...built.claim, at: Date.now() - 5000 };
      const result = await verifyClaim(claim, httpSandbox(base), { sleep: realSleep, maxPolls: args.max_polls ?? 4 });
      const plan = reconcile(claim, result);
      return {
        scenario: scenario.id,
        base_url: base,
        verdict: result.verdict,
        confidence: result.confidence,
        corroborating_sources: result.corroborating_sources,
        reasons: result.reasons.map((r) => ({ code: r.code, source: r.source, message: r.message })),
        plan,
        evidence_digest: result.evidence_digest,
      };
    }

    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function handle(message) {
  const { method, params = {}, id } = message;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO },
    };
  }
  if (method === 'notifications/initialized' || method === 'initialized') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

  if (method === 'tools/call') {
    const { name, arguments: args } = params ?? {};
    try {
      const payload = await callTool(name, args ?? {});
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: false },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `Countercheck error: ${err.message}` }], isError: true },
      };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export async function startServer({ input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      continue;
    }
    if (message.id === undefined || message.id === null) continue; // notification
    const response = await handle(message);
    if (response) output.write(`${JSON.stringify(response)}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  startServer();
}

export { TOOLS, handle, callTool };
