# Countercheck

**No agent gets to say "done". Evidence does.**

An evidence gate that sits between an AI agent and the sentence it is about to say. The agent hands over its claim — "order placed and paid", "refund issued", "booking confirmed" — and Countercheck re-derives the outcome from independent, read-only sources before that sentence reaches a human.

Verdicts: `verified` · `verified_degraded` · `contradicted` · `absent` · `partial` · `duplicated` · `inconclusive`.

```
agent claims "Payment complete"  ──▶  Countercheck  ──▶  verified / contradicted / …
     (HTTP 200)                        │
                                       ├─ order service   (read-only)
                                       ├─ payment ledger  (read-only)
                                       ├─ fulfillment     (read-only)
                                       └─ outbox          (read-only)
```

- **Track 02 — Tools & Toolkits for AI Agents** (also a fit for the Human+Tech Week special track: *Human+AI Collaboration & Trust*).
- Zero dependencies. Node 20+. The same engine runs in Node, in the MCP server, and in the browser demo.
- 31 tests, including the eight end-to-end scenarios and a live HTTP integration.

Live demo: **https://countercheck.pages.dev/** — the eight scenarios replay in the page, from the same modules the CLI and MCP server use.

---

## The failure this exists for

Agents do not usually fail loudly. They fail in the gap between what the transport said and what the world did:

| What the agent saw | What actually happened | What the agent said |
| --- | --- | --- |
| `HTTP 200 {ok:true}` | The handler swallowed its own exception; nothing was written | "Order confirmed" |
| `504 Gateway Timeout` | The capture landed before the gateway gave up | "Payment failed — retrying" |
| `HTTP 200 {status:"declined"}` | The card was declined; the agent read only the status code | "Payment complete" |
| `HTTP 200 {ok:true}` (second attempt) | The first attempt already charged the card | "You paid 49,000 KRW" |

Four of the eight bundled scenarios are exactly those four rows. The other four cover partial fulfillment, a 400 ms read replica, and a total source outage.

## What it does

1. **Claim.** The agent submits the action, the idempotency key, what it expected, and — separately — **what it believes happened**. "I think it failed" and "I think it worked" are different claims and get different decisions.
2. **Probe.** Read-only sources are read with a **consistency point** (`consistent_through`). Absence only counts as evidence if the source is known to reflect writes from before the claim; otherwise the verifier waits, up to a poll budget.
3. **Concord.** Matching is counted across **independent** sources. One match is `verified_degraded`, not `verified`: a replica, a cache, or the same service answering twice is not a second witness.
4. **Decide.** The verdict maps to one of six decisions, with the money-safe defaults baked in.

### Verdicts → decisions

| Verdict | Meaning | Decision | Retry allowed | Human approval |
| --- | --- | --- | --- | --- |
| `verified` | ≥2 independent sources agree | `settle` (or `adopt` if the agent thought it failed) | no | no |
| `verified_degraded` | exactly one source agrees | `hand_off` | no | yes |
| `contradicted` | a source contradicts the claim | `escalate` | no | yes |
| `absent` | the effect does not exist, sources are consistent past the write | `retry_safe` | **once, same key** | no |
| `partial` | money moved, goods did not | `compensate` | no | yes |
| `duplicated` | the effect landed more than once | `compensate` | no | yes |
| `inconclusive` | no readable source | `hand_off` | no | yes |

Two invariants are enforced by tests, not by convention:

- A retry is only ever allowed on a proven **absence** — never on "I couldn't tell".
- Every compensation carries `requires_human_approval: true` and `irreversible: true`.

Each plan also carries `agent_message`: the sentence the agent may say instead of "done". For the timeout case that is *"That call timed out, but the effect did land. I have attached it to this request instead of retrying — nothing was charged twice."*

## Quickstart

```bash
git clone https://github.com/Hoya1203/countercheck.git
cd countercheck
npm test                       # 31 tests, no dependencies to install
node bin/countercheck.js list
node bin/countercheck.js run --scenario all
node bin/countercheck.js run --scenario timeout-after-commit --json
node bin/countercheck.js ledger
```

The demo page needs any static server:

```bash
python3 -m http.server 8000    # then open http://localhost:8000/
```

### From an agent (MCP)

```json
{
  "mcpServers": {
    "countercheck": {
      "command": "node",
      "args": ["/absolute/path/to/countercheck/bin/mcp.js"]
    }
  }
}
```

| Tool | What an agent gets |
| --- | --- |
| `countercheck_list_scenarios` | the replayable failure modes |
| `countercheck_run_scenario` | verdict + evidence + plan for one scenario |
| `countercheck_verify_claim` | "would this claim survive?" with belief/expectation overrides |
| `countercheck_explain_verdict` | the reasoning, the blocked actions, the sentence to say |
| `countercheck_check_ledger` | tamper check over a hash-chained evidence ledger |
| `countercheck_verify_http` | the same gate against a live service over HTTP |

### Against a live service

```bash
node bin/mock-world.js --port 8787 --scenario duplicate-charge
```

```bash
curl -s localhost:8787/observe/payments?order_ref=ord_0002 | jq
# {"source":"payments","status":"found","consistent_through":…,"records":[…]}
```

Any service that answers the four observation endpoints can be verified: `src/adapters/http.js` is the entire seam. The engine itself never touches the network (`tests/hygiene.test.js` enforces it).

## The observation contract

```json
{
  "source": "payments",
  "status": "found | absent | unavailable",
  "observed_at": 1796500000000,
  "consistent_through": 1796499999600,
  "records": [{ "id": "pay_0003", "status": "captured", "amount": 49000 }],
  "reason": "optional, when status is unavailable"
}
```

`consistent_through` is the field that must not be faked. A source that returns `absent` without saying how current it is cannot be used as evidence — that is the difference between a slow replica and a missing charge.

## Architecture

```
src/
  core/canonical.js      canonical JSON + WebCrypto SHA-256 (browser-safe)
  core/clock.js          virtual clock — determinism for the scenarios
  core/ledger.js         hash-chained evidence ledger (append + verify)
  world/sandbox.js       the reference merchant: orders, payments, fulfillment, outbox + fault injection
  sentinel/verify.js     probes, consistency window, concordance, verdicts
  sentinel/reconcile.js  verdict → decision, blocked actions, agent message
  scenarios/index.js     the eight scenarios
  adapters/http.js       the deployment seam (only place the network is touched)
  index.js               one entry point for CLI, MCP and the browser
bin/
  countercheck.js        CLI
  mcp.js                 MCP server over stdio (JSON-RPC, no dependencies)
  mock-world.js          the sandbox served over HTTP
web/ + index.html        the demo page (imports src/ directly, no build step)
tests/                   31 tests: scenarios, verdicts, ledger, MCP, HTTP, hygiene
```

## Why the evidence ledger

Every verdict is appended to a ledger whose entry hash covers the previous entry's hash. A later reader — an auditor, a support agent, the next agent in the chain — can recompute the chain and see whether a verdict was edited or removed after the fact.

```bash
node bin/countercheck.js ledger
# #1 verified  settle  CC-1001 …  8f2b1d0a…
# chain ok · 8 entries · head ca7e701a…
```

## Testing

```
# tests 31
# pass 31
# fail 0
```

What is covered: each scenario's verdict and decision, determinism (two runs produce the same evidence digest), the no-blind-retry invariant, the no-compensation-without-approval invariant, `verified_degraded` on a single source, consistency-window behavior, MCP handshake/tool discovery/tool calls over stdio, ledger tampering (edited entry, removed entry), and a real HTTP round trip against `bin/mock-world.js`.

## Limitations

- The sandbox is a deterministic re-creation of eight failure modes, not recorded production traffic. The verdicts are real; the shop is not.
- The claim timestamp must be in the source's clock. A deployment aligns clocks or sends its claim time with an explicit skew allowance (`countercheck_verify_http` uses 5 s).
- It is not an idempotency layer. It makes the *absence* of idempotency visible before the second charge lands.
- It never decides that a refund should happen. It decides that one is *proposed*, with the evidence attached, for a human to approve.
- Probe contracts are per-source. Wiring a real order service means writing four small read functions; that is deliberate, because the truth of "what the world did" cannot be inferred from a framework.

## License

MIT © 2026 Juho Lee
