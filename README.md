# Nova — Customer Support AI Agent (chat + realtime voice)

A full-stack support agent for a fictional SaaS product ("Nimbus"). It handles **streaming chat** and **live voice** in one shared session. Answers are **grounded in a pgvector policy index**, account actions go through a **multi-step tool loop** with server-side guardrails, and an **observability drawer** shows every step, token, latency and cent.

**Live demo:** https://support-agent-sooty-one.vercel.app · **Walkthrough:** https://www.loom.com/share/e1ccf4e42807406e884ab13de425f6ce

---

## Architecture

```
Browser (Next.js / React)
 ├─ Chat ──POST /api/chat ──────────► SSE stream of AgentEvents (steps, tokens, traces)
 ├─ Voice ─POST /api/realtime/session ► ephemeral client secret (prompt + tools + shared history)
 │         └─ WebRTC ◄──────────────► OpenAI Realtime (server VAD, barge-in, transcripts)
 │             tool calls ─POST /api/tools ─► same tools / guardrails / session state as chat
 │             transcripts ─POST /api/session ─► shared memory
 └─ Observability drawer (per-turn traces from both channels)

Server (Next.js route handlers, Node runtime)
 lib/agent.ts   custom state machine: GUARD → PLAN ⇄ ACT → RESPOND → VERIFY → PERSIST
 lib/llm.ts     streaming LLM w/ timeout, exp. backoff, fallback model, per-call traces
 lib/tools.ts   5 mock tools + deterministic eligibility rules + retry/timeout wrapper
 lib/rag.ts     embeddings + pgvector match_documents (tier-filtered) + confidence score
 lib/store.ts   Supabase sessions/messages (in-memory fallback)

Supabase Postgres: documents(vector 1536, HNSW) · sessions(state jsonb) · messages(channel)
```

### Why these choices
- **One Next.js app.** Frontend and backend deploy together on Vercel, share TypeScript types (`lib/types.ts`), and run route handlers on the Node runtime so the SSE streams work.
- **Custom state machine instead of LangGraph.** The flow is small and explicit. Owning the loop made it easy to emit a UI event at every transition, enforce iteration caps, and use different failure policies per state. The trade-off: there's no built-in checkpointing or graph visualiser.
- **WebRTC Realtime for voice** (instead of an STT → LLM → TTS chain). It's one hop with lower latency, and browser echo cancellation is built in. Server VAD with `interrupt_response: true` gives true barge-in: the server cancels the response and truncates the unplayed audio. The trade-off: the realtime model is a different model from the chat agent. I kept behaviour consistent by sharing the **same system prompt, tools, tool executor, guardrails and session state** between channels.

## RAG & grounding

**Corpus:** `data/policies/*.md`, made up of 5 general policies plus 3 tier-specific support guides. Each file carries a `tier` front-matter field: `all`, `free`, `pro` or `enterprise`.

**Chunking (`lib/chunking.ts`):**
- **One chunk per `##` section.** Policy docs are written so that each section answers one question, which makes headings the natural semantic boundary. Fixed-size windows would cut rules off from their conditions (for example, "refundable within 30 days" in one chunk and "…only if contract is active" in the next).
- **Each chunk starts with its heading path**, e.g. `Refund Policy > Enterprise contracts`. A section's text often doesn't name its own subject, so the prefix keeps the embedding anchored to it.
- **Sections over ~1,200 characters are split by paragraph** with one paragraph of overlap. Nothing in the current corpus hits that limit; the split is there so the corpus can grow.
- The result is 31 chunks, each roughly 60–120 tokens. Small chunks keep retrieval precise, and k=4 gives enough context.

**Tier-aware retrieval.** Once `get_account_status` knows the customer's tier, `match_documents` filters to `tier IN ('all', <tier>)`. A Free user can never be shown Enterprise-only instructions such as SSO setup.

**Three layers of guardrails:**
1. **Confidence bands, not a single cutoff.** With `text-embedding-3-small` on this corpus, a correct match ("what plans do you have?" → *Plans and pricing*, 0.37) and a non-answer ("student discounts?" → nearest chunk 0.31) sit only ~0.05 apart, so no single threshold separates them reliably. I use three bands on the top score: **≥ 0.40** answer from the docs; **0.30–0.40** grey zone, where the model may answer only if the chunks literally answer the question, else it must escalate; **< 0.30** always escalate. In chat, the grey zone is backstopped by the verifier below. Scores show in the trace drawer, and `GET /api/search?q=…&tier=…` exposes them for tuning.
2. **Secondary verification.** After any answer that used policies, a cheap JSON-mode verifier checks every policy, price and timeline claim against the retrieved chunks. If the answer is ungrounded, it's flagged in the UI and a human ticket is opened automatically.
3. **Deterministic business rules.** `execute_action` re-checks eligibility in code: refund windows, contract status, Enterprise MSA, pause limits. Even a jailbroken or confused model can't issue an ineligible refund. Actions also refuse to run until `verify_identity`, `get_account_status` and a tier-filtered `search_policies` have succeeded in this session, so every action is grounded in the policy for that customer's tier.

**Grounding by construction:** the first LLM step of every chat turn runs with `tool_choice: "required"`, so the model can't skip retrieval and answer a product question from memory (I saw it do exactly that for "how do I reset my password?" before this change). Small talk and off-topic questions still go through a search, get *low confidence*, and are answered or declined per the tool's instruction. The cost is one extra embedding call (~$0.000002) on trivial turns.

**Account safety:** verification locks after 3 wrong PINs per session (no PIN brute-forcing), the agent can only act on the *verified* customer's own account, and completed actions are kept in a session action log that's injected into every turn, so later questions like "what was my confirmation number?" are answered from records, never invented.

There's also a light **input guard**: a length cap plus a check for obvious prompt-injection patterns. **Scope rules** in the prompt cover out-of-domain questions ("capital of France") and get a polite one-line decline.

## Multi-step tool orchestration

| Tool | What it does |
|---|---|
| `verify_identity(email, pin)` | Checks the email + PIN against the mock CRM and stores the verified customer in session state |
| `get_account_status()` | Returns tier, billing cycle, **contract status**, last charge and renewal date |
| `search_policies(query)` | Tier-filtered RAG with confidence |
| `execute_action(action, reason)` | Simulated refund / cancel / pause / resend invoice / upgrade, with policy checks |
| `escalate_to_human(reason, priority)` | Creates a ticket |

Typical chain: *"Refund my last charge"* → verify → account status → policy search (refund rules for the Pro tier) → execute → grounded confirmation. Every transition streams to the UI as a live step chip (spinner → ✓ with duration). In voice, the same chips appear when the realtime model calls tools.

## Resilience

| Failure | Behaviour |
|---|---|
| LLM timeout (per-call `AbortController`) | Primary model → immediately switches to the **fallback model** |
| 429 / 5xx | Exponential backoff with jitter (2 retries) → fallback model → friendly degraded message; session is preserved |
| Partial stream then failure | A `reset` event clears partial text before the retry re-streams |
| Tool error / timeout (6s) | 1 automatic retry, then a structured error to the model, which apologises and offers escalation instead of inventing results |
| Grounding verifier down | Answer stands; trace marks the check as skipped |
| Voice session can't start / WebRTC drops | Banner, then automatic switch back to chat; history is intact |

**Failure injection (⚡ menu in the UI)** lets you trigger each of these live: fail a specific tool, slow tools down, force a primary-LLM timeout, or rate-limit every model call.

## Session memory across chat ↔ voice

- `sessions.state` holds verification, tier and tickets. `messages` holds every turn tagged `chat` or `voice`.
- **Chat → voice:** the realtime session's instructions include the session state plus the last 12 turns, so Nova doesn't re-greet you or ask you to re-verify.
- **Voice → chat:** voice transcripts are persisted as they complete, and the chat agent sees them as `[via voice] …`.
- The session id lives in `localStorage`, so a page reload restores the conversation.

## Observability

The drawer shows, per turn: time to first token, total latency, the step timeline with durations and tool I/O, every model call (model, purpose, attempt number, input/output tokens, latency, estimated cost, errors), retrieved chunks with similarity scores, and the full final prompt. Session totals sit at the top. Voice turns use Realtime `response.done` usage, and voice latency is measured from end of speech to first audio transcript. Prices are estimates in `lib/config.ts`.

## Testing

`GET /api/selftest?token=$SELFTEST_TOKEN` runs ~20 scripted, multi-turn conversations end to end against the real stack (LLM, pgvector, tools, guardrails, failure injection) in parallel and returns pass/fail per case with transcripts for failures (`&verbose=1` for all, `&only=<name>` to filter). Covered: policy answers, typo tolerance, escalation of unknown topics, off-topic/small-talk handling, prompt injection, privacy of other customers' data, the full refund chain + confirmation-ID memory + no double refund, refusals (expired / past-due / Enterprise), upgrade→pause→pause state changes, PIN lockout, tier filtering both ways, and the three chaos modes.

## Run locally

```bash
npm install
cp .env.example .env.local        # add OPENAI_API_KEY (+ Supabase, optional)
# Supabase: run supabase/schema.sql in the SQL editor, then:
npm run ingest                    # chunk + embed + upsert policies (optional: the app
                                  # self-seeds an empty documents table on first search)
npm run dev                       # http://localhost:3000
```

Without Supabase, the app embeds the corpus in memory on first use and keeps sessions in memory. That's fine locally, but not durable on serverless.

## Deploy (Vercel)
1. Push to GitHub → **New Project** in Vercel → import the repo (framework auto-detected).
2. Add the env vars from `.env.example`. At minimum: `OPENAI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`.
3. Deploy. Voice needs HTTPS for microphone access, which Vercel provides.

## Demo accounts

| Email | PIN | Profile |
|---|---|---|
| priya@example.com | 1234 | Pro monthly, active, charged 5 days ago → refund **allowed** |
| lee@example.com | 9999 | Pro annual, **expired** → refund/cancel refused |
| omar@example.com | 2468 | Pro, **past due**, already paused this year |
| sam@example.com | 5678 | Free |
| dana@acme.com | 4321 | Enterprise → actions routed to account manager |

## Trade-offs & what I'd do next
- **Evaluation.** Add a small golden set (question → expected sections / expected escalation) and run it in CI to tune the confidence bands against data instead of by inspection. Hybrid retrieval (below) would also widen the gap between real matches and non-answers.
- **Hybrid retrieval.** Add BM25 alongside the vectors, plus a reranker for exact-term queries (plan names, error codes).
- **Voice grounding.** The verifier runs on chat answers only. Voice relies on the tool-level confidence gate and rules, because a post-hoc check can't un-say audio. Next step: verify transcripts asynchronously and correct in a follow-up turn.
- **Auth & rate limiting.** Demo sessions are anonymous. In production: real auth, per-user rate limits on `/api/*`, and Supabase RLS.
- **Tracing backend.** Traces live in the browser. Ship them to Langfuse or OpenTelemetry for persistence and aggregate dashboards.
