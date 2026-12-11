#!/usr/bin/env node
// countercheck — run the gate from a terminal.
//
//   countercheck list
//   countercheck run --scenario all
//   countercheck run --scenario timeout-after-commit --json
//   countercheck ledger

import { runScenario, runAll, SCENARIOS, describeScenario } from '../src/index.js';
import { EvidenceLedger } from '../src/core/ledger.js';

const args = process.argv.slice(2);
const command = args[0] ?? 'run';

function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const useJson = Boolean(flag('json', false));
const useColor = process.stdout.isTTY && !useJson;
const c = (code, s) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
const green = (s) => c('32', s);
const red = (s) => c('31', s);
const yellow = (s) => c('33', s);
const grey = (s) => c('90', s);
const bold = (s) => c('1', s);

const VERDICT_COLOR = {
  verified: green,
  verified_degraded: yellow,
  contradicted: red,
  absent: red,
  partial: red,
  duplicated: red,
  inconclusive: yellow,
};

if (command === 'list') {
  for (const s of SCENARIOS) {
    const d = describeScenario(s);
    console.log(`${String(d.order).padStart(2)}. ${bold(d.id)}  ${grey(`[${d.fault}]`)}`);
    console.log(`    ${d.title} — ${d.tagline}`);
    console.log(`    expected: ${d.expected.verdict} → ${d.expected.decision}`);
  }
  process.exit(0);
}

if (command === 'ledger') {
  const all = await runAll();
  const check = await EvidenceLedger.verify(all.ledger);
  if (useJson) {
    console.log(JSON.stringify({ ledger: all.ledger, check, summary: all.summary }, null, 2));
  } else {
    console.log(bold('Evidence ledger'));
    for (const e of all.ledger) {
      console.log(`  #${e.seq}  ${e.verdict.padEnd(19)} ${e.decision.padEnd(11)} ${grey(e.subject)}  ${grey(e.hash.slice(0, 16))}…`);
    }
    console.log(check.ok ? green(`chain ok · ${check.entries} entries · head ${check.head.slice(0, 16)}…`) : red(`chain broken at #${check.broken_at}: ${check.reason}`));
  }
  process.exit(check.ok ? 0 : 1);
}

// run
const target = flag('scenario', 'all');

if (target === 'all') {
  const all = await runAll();
  if (useJson) {
    console.log(JSON.stringify(all, null, 2));
    process.exit(0);
  }
  console.log(bold('\nCountercheck — eight agent claims, verified against independent sources\n'));
  for (const run of all.runs) {
    const paint = VERDICT_COLOR[run.result.verdict] ?? yellow;
    console.log(`${String(run.scenario.order).padStart(2)}. ${bold(run.scenario.id)}`);
    console.log(`    agent says : ${grey(`"${run.claim.agent.reported}"`)}`);
    console.log(`    verdict    : ${paint(run.result.verdict)}  ${grey(`(${run.result.reasons.filter((r) => r.source !== 'countercheck')[0]?.code ?? ''}, ${run.result.polls} poll${run.result.polls > 1 ? 's' : ''})`)}`);
    console.log(`    decision   : ${bold(run.plan.decision)} — ${run.plan.title}`);
    console.log(`    says instead: ${run.plan.agent_message}`);
    console.log('');
  }
  const s = all.summary;
  console.log(bold('Summary'));
  console.log(`  ${s.total} claims · ${green(`${s.settled} settled`)} · ${yellow(`${s.stopped} stopped or escalated`)} · ${red(`${s.needs_human_approval} need a human`)}`);
  console.log(`  ${all.ledger_check.ok ? green('ledger sealed and verified') : red('ledger broken')} · head ${all.ledger_check.head.slice(0, 16)}…\n`);
  process.exit(0);
}

const run = await runScenario(target);
if (useJson) {
  console.log(JSON.stringify(run, null, 2));
} else {
  console.log(bold(`\n${run.scenario.title} (${run.scenario.id})`));
  console.log(grey(`fault: ${run.scenario.fault}`));
  console.log(`\nagent says   : "${run.claim.agent.reported}"`);
  console.log(`expected     : ${JSON.stringify(run.claim.expected)}`);
  console.log(`verdict      : ${(VERDICT_COLOR[run.result.verdict] ?? yellow)(run.result.verdict)}  confidence ${run.result.confidence}`);
  console.log(`corroborated : ${run.result.corroborating_sources.join(', ') || '(none)'}`);
  for (const r of run.result.reasons) console.log(`  ${grey('·')} ${r.code} ${grey(`[${r.source}]`)} ${r.message}`);
  console.log(`\ndecision     : ${bold(run.plan.decision)} — ${run.plan.title}`);
  console.log(`retry safe   : ${run.plan.safe_to_retry ? yellow('yes') : green('no')}`);
  console.log(`needs human  : ${run.plan.requires_human_approval ? yellow('yes') : 'no'}`);
  console.log(`\nsay this     : "${run.plan.agent_message}"`);
  console.log(`evidence     : ${run.result.evidence_digest}\n`);
}
