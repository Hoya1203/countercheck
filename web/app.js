import { SCENARIOS, describeScenario, runScenario, runAll } from '../src/index.js';

const VERDICT_TONE = {
  verified: 'ok',
  verified_degraded: 'warn',
  contradicted: 'bad',
  absent: 'bad',
  partial: 'bad',
  duplicated: 'bad',
  inconclusive: 'warn',
};

const VERDICT_GLYPH = {
  verified: '✓',
  verified_degraded: '~',
  contradicted: '✕',
  absent: '✕',
  partial: '✕',
  duplicated: '✕',
  inconclusive: '?',
};

const DECISION_TONE = {
  settle: 'ok',
  adopt: 'ok',
  retry_safe: 'warn',
  escalate: 'bad',
  compensate: 'bad',
  hand_off: 'warn',
};

const SOURCE_LABEL = {
  orders: 'order service',
  payments: 'payment ledger',
  fulfillment: 'fulfillment',
  messages: 'outbox',
  consistency: 'consistency window',
};

const $ = (sel) => document.querySelector(sel);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function krw(n) {
  return typeof n === 'number' ? `${n.toLocaleString('en-US')} KRW` : '';
}

let currentId = SCENARIOS[0].id;
let lastRuns = [];

function renderList() {
  const list = $('#scenario-list');
  list.innerHTML = SCENARIOS.map((s) => {
    const d = describeScenario(s);
    const tone = VERDICT_TONE[d.expected.verdict] ?? 'warn';
    return `<li>
      <button class="scenario ${d.id === currentId ? 'active' : ''}" data-id="${d.id}">
        <span class="num">${String(d.order).padStart(2, '0')}</span>
        <span class="body">
          <span class="title">${esc(d.title)}</span>
          <span class="meta"><code>${esc(d.id)}</code></span>
        </span>
        <span class="tick ${tone}" title="expected ${esc(d.expected.verdict)}">${VERDICT_GLYPH[d.expected.verdict] ?? '·'}</span>
      </button>
    </li>`;
  }).join('');
  $('#scenario-count').textContent = `${SCENARIOS.length}`;
  list.querySelectorAll('button.scenario').forEach((btn) => {
    btn.addEventListener('click', () => select(btn.dataset.id));
  });
}

async function select(id) {
  currentId = id;
  renderList();
  const detail = $('#detail');
  detail.innerHTML = '<div class="placeholder">Replaying…</div>';
  const run = await runScenario(id);
  renderDetail(run);
  history.replaceState(null, '', `#${id}`);
}

function renderDetail(run) {
  const s = run.scenario;
  const r = run.result;
  const p = run.plan;
  const tone = VERDICT_TONE[r.verdict] ?? 'warn';

  const observations = r.observations
    .map((o) => {
      const status = o.status === 'found' ? 'ok' : o.status === 'absent' ? 'bad' : o.status === 'unavailable' ? 'bad' : 'warn';
      const detail =
        o.status === 'found'
          ? o.records
              .map((rec) => Object.entries(rec)
                .filter(([k]) => ['id', 'status', 'amount', 'sku', 'kind'].includes(k))
                .map(([k, v]) => `${k}=${k === 'amount' ? krw(v) : v}`)
                .join(' '))
              .join(' · ')
          : o.reason ?? '';
      return `<li class="obs ${status}">
        <span class="src">${esc(SOURCE_LABEL[o.source] ?? o.source)}</span>
        <span class="st">${esc(o.status)}</span>
        <span class="cut">consistent through ${esc(o.consistent_through_iso.slice(11, 23))}</span>
        <span class="rec">${esc(detail)}</span>
      </li>`;
    })
    .join('');

  const reasons = r.reasons
    .map((x) => `<li class="${x.source === 'countercheck' ? 'headline' : ''}">
      <code>${esc(x.code)}</code>
      <span class="src">${esc(SOURCE_LABEL[x.source] ?? x.source)}</span>
      <span class="msg">${esc(x.message)}</span>
    </li>`)
    .join('');

  const blocked = p.blocked.length
    ? p.blocked.map((b) => `<li>${esc(b)}</li>`).join('')
    : '<li class="none">Nothing blocked.</li>';

  const actions = p.actions.map((a) => `<li><code>${esc(a.type)}</code> ${esc(a.note)}</li>`).join('');

  const evidenceRows = r.observations
    .map((o) => `<tr><td>${esc(o.source)}</td><td>${esc(o.status)}</td><td><code>${esc(o.digest.slice(0, 16))}…</code></td><td>${o.records.length}</td></tr>`)
    .join('');

  $('#detail').innerHTML = `
    <div class="detail-head reveal">
      <div class="crumb">Scenario ${String(s.order).padStart(2, '0')} · <code>${esc(s.id)}</code></div>
      <h2>${esc(s.title)}</h2>
      <p class="tagline">${esc(s.tagline)}</p>
      <div class="chips">
        <span class="chip">fault: ${esc(s.fault)}</span>
        <span class="chip quiet">${esc(s.lesson)}</span>
      </div>
    </div>

    <div class="pair reveal" style="--d:60ms">
      <div class="block claim">
        <div class="label">The agent is about to say</div>
        <blockquote>“${esc(run.claim.agent.reported)}”</blockquote>
        <dl>
          <div><dt>action</dt><dd><code>${esc(run.claim.action)}</code></dd></div>
          <div><dt>idempotency key</dt><dd><code>${esc(run.claim.ref)}</code></dd></div>
          <div><dt>agent believes</dt><dd>${run.claim.agent.state === 'reported_failure' ? 'it failed' : 'it worked'}</dd></div>
          <div><dt>expected</dt><dd><code>${esc(JSON.stringify(run.claim.expected))}</code></dd></div>
        </dl>
      </div>
      <div class="block naive">
        <div class="label">Without the gate</div>
        <p>${esc(s.if_no_countercheck)}</p>
      </div>
    </div>

    <div class="block reveal" style="--d:120ms">
      <div class="label">Probes — ${r.observations.length} read-only sources, ${r.polls} poll${r.polls > 1 ? 's' : ''} on a virtual clock</div>
      <ul class="obs-list">${observations}</ul>
    </div>

    <div class="verdict-card ${tone} reveal" style="--d:180ms">
      <div class="verdict-main">
        <span class="verdict-word">${esc(r.verdict)}</span>
        <span class="conf">confidence ${r.confidence.toFixed(2)} · corroborated by ${r.corroborating_sources.length ? esc(r.corroborating_sources.map((x) => SOURCE_LABEL[x] ?? x).join(', ')) : 'nothing readable'}</span>
      </div>
      <ul class="reasons">${reasons}</ul>
    </div>

    <div class="block plan reveal ${DECISION_TONE[p.decision] ?? 'warn'}" style="--d:240ms">
      <div class="label">Decision</div>
      <div class="plan-head">
        <code class="decision">${esc(p.decision)}</code>
        <h3>${esc(p.title)}</h3>
      </div>
      <p class="rationale">${esc(p.rationale)}</p>
      <div class="flags">
        <span class="flag ${p.safe_to_retry ? 'warn' : 'ok'}">retry ${p.safe_to_retry ? 'allowed once' : 'blocked'}</span>
        <span class="flag ${p.requires_human_approval ? 'warn' : ''}">human approval ${p.requires_human_approval ? 'required' : 'not needed'}</span>
        <span class="flag ${p.irreversible ? 'bad' : ''}">${p.irreversible ? 'irreversible' : 'reversible'}</span>
      </div>
      <div class="plan-body">
        <div>
          <h4>Blocked for the agent</h4>
          <ul class="blocked">${blocked}</ul>
        </div>
        <div>
          <h4>Next actions</h4>
          <ul class="actions">${actions}</ul>
        </div>
      </div>
      <div class="say">
        <span class="label">Say this instead</span>
        <p>“${esc(p.agent_message)}”</p>
      </div>
    </div>

    <details class="evidence reveal" style="--d:300ms">
      <summary>Evidence and digest</summary>
      <table>
        <thead><tr><th>source</th><th>observation</th><th>record digest</th><th>records</th></tr></thead>
        <tbody>${evidenceRows}</tbody>
      </table>
      <p class="digest">evidence_digest <code>${esc(r.evidence_digest)}</code></p>
      <button class="ghost" id="copy-json">Copy run JSON</button>
    </details>
  `;

  const copy = $('#copy-json');
  if (copy) {
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(JSON.stringify(run, null, 2));
      copy.textContent = 'Copied';
      setTimeout(() => (copy.textContent = 'Copy run JSON'), 1200);
    });
  }
}

async function renderMatrix() {
  const all = await runAll();
  lastRuns = all.runs;
  const rows = all.runs
    .map((run) => {
      const tone = VERDICT_TONE[run.result.verdict] ?? 'warn';
      const dtone = DECISION_TONE[run.plan.decision] ?? 'warn';
      return `<tr data-id="${run.scenario.id}" tabindex="0">
        <td><code>${esc(run.scenario.id)}</code></td>
        <td>${esc(run.scenario.fault)}</td>
        <td><span class="tag ${tone}">${esc(run.result.verdict)}</span></td>
        <td><span class="tag ${dtone}">${esc(run.plan.decision)}</span></td>
        <td>${run.plan.safe_to_retry ? 'yes' : 'no'}</td>
        <td>${run.plan.requires_human_approval ? 'yes' : '—'}</td>
      </tr>`;
    })
    .join('');

  $('#matrix-body').innerHTML = `<table class="matrix-table">
    <thead><tr><th>scenario</th><th>injected fault</th><th>verdict</th><th>decision</th><th>retry allowed</th><th>human approval</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;

  const s = all.summary;
  $('#matrix-summary').innerHTML = `
    <div class="kpis">
      <div><span class="k">${s.total}</span><span class="v">claims replayed</span></div>
      <div><span class="k ok">${s.settled}</span><span class="v">settled cleanly</span></div>
      <div><span class="k warn">${s.stopped}</span><span class="v">stopped, escalated or compensated</span></div>
      <div><span class="k bad">${s.needs_human_approval}</span><span class="v">needed a human</span></div>
      <div><span class="k ok">${s.blind_retries_prevented}</span><span class="v">blind retry prevented</span></div>
      <div><span class="k ${all.ledger_check.ok ? 'ok' : 'bad'}">${all.ledger_check.ok ? 'sealed' : 'broken'}</span><span class="v">ledger chain, ${all.ledger_check.entries} entries</span></div>
    </div>`;

  document.querySelectorAll('#matrix-body tr[data-id]').forEach((tr) => {
    const open = () => {
      select(tr.dataset.id);
      document.querySelector('.workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    tr.addEventListener('click', open);
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') open();
    });
  });

  $('#seal').textContent = all.ledger_check.ok
    ? `ledger sealed · head ${all.ledger_check.head.slice(0, 12)}… · ${all.ledger_check.entries} entries`
    : 'ledger chain broken';
}

function init() {
  renderList();
  $('#run-all').addEventListener('click', async () => {
    await renderMatrix();
    document.querySelector('.workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
    await select(SCENARIOS[SCENARIOS.length - 1].id);
  });
  const fromHash = location.hash.replace('#', '');
  const startId = SCENARIOS.some((s) => s.id === fromHash) ? fromHash : currentId;
  select(startId);
  renderMatrix();
}

init();
