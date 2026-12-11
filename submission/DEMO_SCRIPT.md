# Demo video — shot list (target 2:10, hard ceiling 3:00)

Screen-recorded, no slides needed for the video itself. Everything below happens in real time in the browser at https://countercheck.pages.dev/ — no cuts that hide a step.

| # | Time | On screen | Voice-over |
| --- | --- | --- | --- |
| 1 | 0:00–0:10 | Hero: title, "No agent gets to say done. Evidence does." | "This is Countercheck. It sits between an AI agent and the sentence it's about to say." |
| 2 | 0:10–0:25 | Scroll to the four pillars | "An agent decides it's done from an HTTP status code. The status code is the transport talking, not the world." |
| 3 | 0:25–0:45 | Click **timeout-after-commit** | "Here the payment gateway timed out — after the capture landed. The agent believes it failed and is about to retry." |
| 4 | 0:45–1:05 | Scroll to probes + verdict | "Countercheck reads the order service, the payment ledger, the fulfillment feed and the outbox. Two of them agree: the money moved. Verdict: verified." |
| 5 | 1:05–1:20 | Plan card: adopt, retry blocked, agent message | "The decision is to adopt the effect, not retry. Retry would charge this customer twice for one lamp. And this is the sentence the agent is allowed to say instead." |
| 6 | 1:20–1:35 | Click **duplicate-charge** | "Now the retry already happened before anyone was checking: two captures, one order. The only permitted action is a refund — proposed, with the evidence, for a human to approve." |
| 7 | 1:35–1:50 | Click **blind-sources** | "And when every source is down? The verdict is inconclusive, and the agent is still not allowed to retry. 'I couldn't tell' is not permission." |
| 8 | 1:50–2:00 | Click **Replay all eight**, show the matrix | "Eight failure modes, replayed live in the page by the same engine the CLI and the MCP server run." |
| 9 | 2:00–2:15 | Terminal: `npm test`, `node bin/countercheck.js ledger` | "Thirty-one tests, and the two safety invariants are assertions: no blind retry, no compensation without a human. Every verdict is sealed into a hash-chained ledger." |
| 10 | 2:15–2:25 | MCP config + one tool call | "It's an MCP server, so any agent can call the gate before it reports back." |

## Recording notes

- 1440×900 browser window, 100% zoom, dark UI, no bookmarks bar.
- Move the pointer slowly; pause one beat after each click so the reveal animation finishes.
- Terminal font ≥ 14 px; run `npm test` once beforehand so the cache is warm.
- Export MP4 (H.264, 1080p or 1440×900, ≤ 3:00). Upload as a public YouTube video if the form wants a URL, otherwise attach the MP4.
