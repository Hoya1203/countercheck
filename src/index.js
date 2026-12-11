// One entry point for the CLI, the MCP server and the browser demo, so that
// all three run the exact same code and cannot drift apart.

import { EvidenceLedger } from './core/ledger.js';
import { digestOf } from './core/canonical.js';
import { verifyClaim } from './sentinel/verify.js';
import { reconcile } from './sentinel/reconcile.js';
import { SCENARIOS, getScenario } from './scenarios/index.js';

export { SCENARIOS, getScenario, verifyClaim, reconcile, EvidenceLedger };
export { VERDICT } from './sentinel/verify.js';
export { DECISION } from './sentinel/reconcile.js';

export function describeScenario(scenario) {
  return {
    id: scenario.id,
    order: scenario.order,
    title: scenario.title,
    tagline: scenario.tagline,
    fault: scenario.fault,
    lesson: scenario.lesson,
    if_no_countercheck: scenario.if_no_countercheck,
    expected: scenario.expected,
  };
}

export async function runScenario(id, options = {}) {
  const scenario = options.scenario ?? getScenario(id);
  const { sandbox, claim, error } = scenario.build(options);
  const startedAt = sandbox.clock.now();
  const result = await verifyClaim(claim, sandbox, options.verify ?? {});
  const plan = reconcile(claim, result);
  return {
    scenario: describeScenario(scenario),
    claim,
    result,
    plan,
    transport_error: error ?? null,
    elapsed_ms: sandbox.clock.now() - startedAt,
    run_at_iso: new Date(Date.now()).toISOString(),
  };
}

export async function runAll(options = {}) {
  const ledger = new EvidenceLedger();
  const runs = [];
  for (const scenario of SCENARIOS) {
    const run = await runScenario(scenario.id, { ...options, scenario });
    const entry = await ledger.append({
      at: new Date(run.result.verified_at).toISOString(),
      subject: `${scenario.id} · ${claimSubject(run.claim)}`,
      verdict: run.result.verdict,
      decision: run.plan.decision,
      claim_hash: await digestOf(run.claim),
      evidence_digest: run.result.evidence_digest,
    });
    runs.push({ ...run, ledger_entry: entry });
  }
  return {
    runs,
    ledger: ledger.toJSON(),
    summary: summarize(runs),
    ledger_check: await EvidenceLedger.verify(ledger.toJSON()),
  };
}

export function claimSubject(claim) {
  if (!claim) return '';
  const amount = claim.expected?.amount ? ` ${claim.expected.amount.toLocaleString('en-US')} KRW` : '';
  return `${claim.action}${amount} (${claim.ref})`;
}

export function summarize(runs) {
  const counts = { verified: 0, contradicted: 0, absent: 0, partial: 0, duplicated: 0, inconclusive: 0, verified_degraded: 0 };
  let settled = 0;
  let stopped = 0;
  let needsHuman = 0;
  let blindRetriesPrevented = 0;
  for (const run of runs) {
    counts[run.result.verdict] = (counts[run.result.verdict] ?? 0) + 1;
    if (['settle', 'adopt'].includes(run.plan.decision)) settled += 1;
    if (['retry_safe', 'escalate', 'compensate', 'hand_off'].includes(run.plan.decision)) stopped += 1;
    if (run.plan.requires_human_approval) needsHuman += 1;
    if (run.plan.safe_to_retry === false && run.claim.agent.state === 'reported_failure') blindRetriesPrevented += 1;
  }
  return {
    total: runs.length,
    verdicts: counts,
    settled,
    stopped,
    needs_human_approval: needsHuman,
    blind_retries_prevented: blindRetriesPrevented,
  };
}
