import test from 'node:test';
import assert from 'node:assert/strict';

import { runScenario, SCENARIOS } from '../src/index.js';
import { VERDICT } from '../src/sentinel/verify.js';
import { DECISION } from '../src/sentinel/reconcile.js';

for (const scenario of SCENARIOS) {
  test(`${scenario.id}: reaches the expected verdict and decision`, async () => {
    const run = await runScenario(scenario.id);
    assert.equal(run.result.verdict, scenario.expected.verdict, `${scenario.id} verdict`);
    assert.equal(run.plan.decision, scenario.expected.decision, `${scenario.id} decision`);
    assert.ok(run.result.reasons.length > 0, 'a verdict always carries reasons');
    assert.ok(run.result.observations.length > 0, 'a verdict always carries observations');
    assert.match(run.result.evidence_digest, /^[0-9a-f]{64}$/);
  });
}

test('no scenario ever allows a retry after money moved without evidence of absence', async () => {
  for (const scenario of SCENARIOS) {
    const run = await runScenario(scenario.id);
    const moneyMoved = Boolean(run.claim.expected?.payment);
    if (moneyMoved && run.plan.safe_to_retry) {
      assert.equal(run.result.verdict, VERDICT.ABSENT, `${scenario.id}: retry is only allowed on proven absence`);
    }
    if (run.plan.decision === DECISION.COMPENSATE) {
      assert.equal(run.plan.requires_human_approval, true, `${scenario.id}: compensation moves money, so a human approves it`);
      assert.equal(run.plan.irreversible, true);
    }
    assert.equal(typeof run.plan.agent_message, 'string');
    assert.ok(run.plan.agent_message.length > 20, 'every plan carries something the agent can say instead of "done"');
  }
});

test('an agent that thinks it failed never gets a blind retry', async () => {
  for (const scenario of SCENARIOS) {
    const run = await runScenario(scenario.id);
    if (run.claim.agent.state !== 'reported_failure') continue;
    assert.equal(run.plan.safe_to_retry, false);
  }
});

test('every scenario is deterministic: two runs give the same verdict and evidence digest', async () => {
  for (const scenario of SCENARIOS) {
    const a = await runScenario(scenario.id);
    const b = await runScenario(scenario.id);
    assert.equal(a.result.verdict, b.result.verdict);
    assert.equal(a.result.evidence_digest, b.result.evidence_digest, `${scenario.id}: evidence must not drift between runs`);
    assert.equal(a.result.polls, b.result.polls);
  }
});
