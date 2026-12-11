# Agent Stack 48 — submission sheet

Everything the lablab.build submission form asks for, written out and kept in the repo so the form can be filled from it without improvising.

## Project

**Title**
Countercheck — no agent gets to say "done"

**Short description (one or two sentences)**
An evidence gate for AI agents: before an agent tells a human "it's done", Countercheck re-derives the outcome from independent read-only sources and returns a verdict — verified, contradicted, absent, partial, duplicated, or inconclusive — plus what the agent may do next.

**Long description**
An agent that books, pays, or files something decides whether it succeeded from an HTTP status code. The status code is the transport talking, not the world: a handler can return 200 and write nothing, a gateway can time out after the money moved, a payment provider can put a decline in the body under a 200, and a retry can charge the customer twice for one order.

Countercheck sits between the agent and the sentence it is about to say. The agent submits a claim — action, idempotency key, expected state, and what it believes happened — and Countercheck reads independent sources (order service, payment ledger, fulfillment feed, outbox) with a consistency point, so that absence of a record only counts as evidence once the source is known to reflect writes from before the claim. Matching is counted across independent sources: one source is `verified_degraded`, not `verified`, because a replica, a cache, or the same service answering twice is not a second witness.

Six verdicts map to six decisions. A proven absence permits exactly one retry with the same idempotency key. A lost response with a landed effect is *adopted*, never retried. A duplicate or a half-finished flow becomes a compensation that is *proposed* with its evidence and **requires human approval** — Countercheck never decides on its own to move money. When nothing is readable, the verdict is `inconclusive` and the decision is to hand off; "I couldn't tell" is never permission.

It ships as a zero-dependency Node toolkit: a CLI, an MCP server over stdio with six tools any MCP-capable agent can call, an HTTP adapter contract for real deployments, and a browser demo that replays eight failure modes in the page from the same engine. Every verdict is appended to a SHA-256 hash-chained ledger, so a later reader can prove no verdict was rewritten. 31 tests cover the scenarios, the invariants (no blind retry, no compensation without approval), determinism, ledger tampering, the MCP protocol and a live HTTP round trip.

**Track**
Track 02 — Tools & Toolkits for AI Agents

**Special track (also submitted to)**
Human+Tech Week — *Human+AI Collaboration & Trust*: the product is about accountability and meaningful human oversight in agentic workflows, and every irreversible step is returned to a person.

**Technology / category tags**
AI agents · MCP · agent reliability · verification · idempotency · payments · Node.js · developer tools

## Links

| Field | Value |
| --- | --- |
| Public GitHub repository | https://github.com/Hoya1203/countercheck |
| Demo / application URL | https://countercheck.pages.dev/ |
| Demo platform | Cloudflare Pages (static, no backend) |
| Recorded demo video | `submission/demo.mp4` — 2:08, 1440×900, H.264, screen-recorded from the live demo (storyboard in `submission/DEMO_SCRIPT.md`) |
| Cover image | `submission/cover.png` (16:9) |
| Slides | `submission/slides.pdf` (6 pages, exported from `submission/slides.html`) |

## What a judge should try, in order

1. Open the demo. Start with **timeout-after-commit** — the agent says "payment failed, retrying"; the gate says the capture exists and blocks the retry. Open **Evidence and digest** to see the record digests.
2. Open **duplicate-charge** — two captures, and the only permitted action is a refund proposed for a human.
3. Open **blind-sources** — every source returns 503, and the answer is still not a retry.
4. Run `npm test`; the invariants are assertions, not prose.
5. Start `node bin/mock-world.js`, point the MCP server's `countercheck_verify_http` at it, and watch the same verdicts come back over HTTP.

## Honest scope statement (for the form's "what it does not do")

The eight failure modes are deterministic re-creations, not captured production traffic. The sandbox merchant is reference infrastructure: the verdicts are real, the shop is not. Wiring a production system means implementing four read-only observation functions per source (`src/adapters/http.js` documents the contract) — deliberately small, because "what the world actually did" cannot be inferred by a framework.
