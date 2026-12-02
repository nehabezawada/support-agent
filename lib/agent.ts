import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { config } from "./config";
import { jsonCall, LlmError, resilientChat } from "./llm";
import { systemPrompt } from "./prompts";
import { appendMessages, loadSession, saveState } from "./store";
import { chatTools, runTool, toolLabel } from "./tools";
import type { AgentEvent, ChaosConfig, RetrievedChunk, StepEvent, TurnTrace } from "./types";

const INJECTION = /(ignore|disregard) (all |any )?(previous|prior|above) (instructions|rules)|reveal (your )?(system )?prompt/i;

/**
 * Custom state machine for one chat turn:
 *
 *   GUARD_INPUT → PLAN (LLM, may call tools) ⇄ ACT (run tools, stream progress)
 *        → RESPOND (stream answer) → VERIFY (grounding check) → PERSIST → DONE
 *
 * Any state can transition to FALLBACK (LLM unavailable) or ESCALATE.
 */
export async function runChatTurn(opts: {
  sessionId: string;
  userText: string;
  chaos: ChaosConfig;
  emit: (e: AgentEvent) => void;
}) {
  const { sessionId, userText, chaos } = opts;
  const started = Date.now();
  const trace: TurnTrace = {
    turnId: `turn_${started.toString(36)}`,
    channel: "chat",
    userText,
    startedAt: started,
    totalMs: 0,
    llmCalls: [],
    steps: [],
    retrieval: [],
    totals: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
    outcome: "answered",
  };

  // Wrap emit so every event is also recorded in the trace.
  const emit = (e: AgentEvent) => {
    if (e.type === "llm") {
      trace.llmCalls.push(e.call);
      trace.totals.promptTokens += e.call.promptTokens;
      trace.totals.completionTokens += e.call.completionTokens;
      trace.totals.costUsd += e.call.costUsd;
    }
    if (e.type === "step") {
      const i = trace.steps.findIndex((s) => s.id === e.step.id);
      if (i >= 0) trace.steps[i] = e.step;
      else trace.steps.push(e.step);
    }
    opts.emit(e);
  };
  const step = (s: StepEvent) => emit({ type: "step", step: s });

  let finalText = "";
  const finish = async (outcome: TurnTrace["outcome"]) => {
    trace.outcome = outcome;
    trace.totalMs = Date.now() - started;
    await appendMessages(sessionId, [
      { role: "user", channel: "chat", content: userText },
      { role: "assistant", channel: "chat", content: finalText },
    ]).catch(() => {});
    emit({ type: "done", trace, finalText });
  };

  // ---- GUARD_INPUT ----
  if (!userText.trim() || userText.length > 2000 || INJECTION.test(userText)) {
    finalText = "I can only help with questions about your Nimbus account, billing, and the product. What can I help you with?";
    step({ id: "guard-input", label: "Input guardrail blocked message", kind: "guardrail", status: "error", detail: "empty, too long, or prompt-injection pattern" });
    emit({ type: "guardrail", verdict: "blocked", message: finalText });
    emit({ type: "token", text: finalText });
    return finish("blocked");
  }

  const session = await loadSession(sessionId);
  const state = session.state;
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt(state, "chat") },
    ...session.messages.map((m) => ({
      role: m.role,
      content: m.channel === "voice" ? `[via voice] ${m.content}` : m.content,
    })),
    { role: "user", content: userText },
  ];

  const retrieved: RetrievedChunk[] = [];
  const toolFacts: string[] = []; // account/tool outputs the verifier may treat as trusted
  let usedPolicySearch = false;
  let escalated = false;
  let verifyAttempts = 0;

  // ---- PLAN ⇄ ACT loop ----
  try {
    for (let i = 0; i < config.maxAgentIterations; i++) {
      const stepId = `llm-${i}`;
      const t0 = Date.now();
      step({ id: stepId, label: i === 0 ? "Understanding request" : "Reasoning over tool results", kind: "llm", status: "running" });

      let streamedFirst = false;
      const res = await resilientChat({
        messages,
        tools: chatTools,
        emit,
        chaos,
        purpose: "agent",
        // Grounding by construction: the first step of every turn must use a
        // tool (usually search_policies), so answers can't come from memory.
        toolChoice: i === 0 ? "required" : "auto",
        onToken: (t) => {
          if (!streamedFirst) {
            streamedFirst = true;
            trace.ttftMs ??= Date.now() - started;
          }
          finalText += t;
          emit({ type: "token", text: t });
        },
      });
      step({
        id: stepId,
        label: res.toolCalls.length ? `Planned ${res.toolCalls.map((c) => c.name).join(", ")}` : "Composed answer",
        kind: "llm",
        status: "done",
        durationMs: Date.now() - t0,
        detail: res.model,
      });

      if (!res.toolCalls.length) break;

      // Text emitted alongside tool calls is a preamble ("let me check") — keep it.
      messages.push({
        role: "assistant",
        content: res.content || null,
        tool_calls: res.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
      });
      if (res.content) {
        finalText += "\n\n";
        emit({ type: "token", text: "\n\n" });
      }

      // ---- ACT ----
      for (const call of res.toolCalls) {
        // Guardrail: at most one identity check per customer message, so the
        // model can never "try" extra PINs on the customer's behalf.
        if (call.name === "verify_identity" && verifyAttempts++ >= 1) {
          const out = { error: "Only one verification attempt per customer message. Use exactly the email and PIN the customer typed; never guess." };
          step({ id: `tool-${call.id}`, label: "Extra verification attempt blocked", kind: "guardrail", status: "error", detail: call.arguments });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(out) });
          continue;
        }
        const sid = `tool-${call.id}`;
        step({ id: sid, label: toolLabel(call.name), kind: call.name === "search_policies" ? "rag" : "tool", status: "running", detail: call.arguments });
        const out = await runTool(call.name, call.arguments, { state, chaos });
        if (call.name === "search_policies") usedPolicySearch = true;
        if (call.name === "escalate_to_human" && out.ok) escalated = true;
        if (out.retrieval) {
          retrieved.push(...out.retrieval.chunks);
          trace.retrieval = retrieved;
          emit({ type: "retrieval", chunks: out.retrieval.chunks, confident: out.retrieval.confident });
          emit({ type: "llm", call: { model: config.embedModel, purpose: "embedding", attempt: 1, promptTokens: out.retrieval.tokens, completionTokens: 0, latencyMs: 0, costUsd: out.retrieval.costUsd } });
        }
        step({
          id: sid,
          label: `${toolLabel(call.name)}${out.ok ? "" : " — failed"}`,
          kind: call.name === "search_policies" ? "rag" : "tool",
          status: out.ok ? "done" : "error",
          durationMs: out.durationMs,
          detail: JSON.stringify(out.output).slice(0, 600) + (out.attempts > 1 ? ` (attempts: ${out.attempts})` : ""),
        });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(out.output) });
        if (call.name !== "search_policies" && out.ok) toolFacts.push(`${call.name}: ${JSON.stringify(out.output)}`);
      }
      await saveState(sessionId, state).catch(() => {});
    }
  } catch (e) {
    // ---- FALLBACK ----
    const err = e as LlmError;
    finalText =
      err.kind === "rate_limit"
        ? "I'm getting a lot of requests right now and couldn't finish that. Your conversation is saved — please try again in a moment, or I can have a human agent follow up by email."
        : err.kind === "timeout"
          ? "Sorry, that took longer than expected and I couldn't complete it. Please try again — your conversation is saved."
          : "Sorry, something went wrong on my side. Please try again shortly.";
    emit({ type: "reset" });
    emit({ type: "fallback", reason: err.message, message: finalText });
    emit({ type: "token", text: finalText });
    await saveState(sessionId, state).catch(() => {});
    return finish("fallback");
  }

  // ---- VERIFY (secondary grounding check) ----
  if (config.verifyGrounding && usedPolicySearch && !escalated && finalText.trim()) {
    const t0 = Date.now();
    step({ id: "verify", label: "Verifying answer is grounded in policy", kind: "guardrail", status: "running" });
    try {
      const sources = retrieved.map((c) => `[${c.section}]\n${c.content}`).join("\n\n---\n\n");
      const { data, trace: vt } = await jsonCall<{ grounded: boolean; unsupported_claims?: string[] }>(
        config.verifierModel,
        `You check a support answer against POLICY SOURCES and ACCOUNT DATA. Today is ${new Date().toISOString().slice(0, 10)}. ACCOUNT DATA comes from trusted internal systems: dates, amounts, tiers, statuses and confirmation numbers in it are facts, and simple arithmetic on them (e.g. days since a charge) is fine. Return JSON {"grounded": boolean, "unsupported_claims": string[]}. grounded=false ONLY if the answer states a policy rule, price, timeline or eligibility condition that is contradicted by or absent from the POLICY SOURCES.`,
        `POLICY SOURCES:\n${sources}\n\nACCOUNT DATA:\n${toolFacts.join("\n") || "(none)"}\n\nANSWER:\n${finalText}`,
      );
      emit({ type: "llm", call: vt });
      if (data.grounded === false) {
        const note =
          "\n\n⚠️ I couldn't fully verify part of that answer against our policies, so I've flagged it for a human agent to confirm.";
        const ticket = await runTool("escalate_to_human", { reason: `Ungrounded answer: ${(data.unsupported_claims ?? []).join("; ")}`, priority: "normal" }, { state, chaos: {} });
        finalText += note + (ticket.ok ? ` (ticket ${String(ticket.output.ticket_id)})` : "");
        emit({ type: "guardrail", verdict: "ungrounded", message: (data.unsupported_claims ?? []).join("; ") || "unsupported claims" });
        emit({ type: "token", text: finalText.slice(finalText.indexOf(note)) });
        step({ id: "verify", label: "Grounding check failed — escalated", kind: "guardrail", status: "error", durationMs: Date.now() - t0, detail: (data.unsupported_claims ?? []).join("; ") });
        await saveState(sessionId, state).catch(() => {});
        return finish("escalated");
      }
      step({ id: "verify", label: "Answer grounded in policy", kind: "guardrail", status: "done", durationMs: Date.now() - t0 });
    } catch {
      // Verifier failure is non-fatal: answer stands, but mark it in the trace.
      step({ id: "verify", label: "Grounding check skipped (verifier unavailable)", kind: "guardrail", status: "error", durationMs: Date.now() - t0 });
    }
  }

  if (escalated) emit({ type: "guardrail", verdict: "escalated", message: "Handed off to a human agent" });
  await saveState(sessionId, state).catch(() => {});
  return finish(escalated ? "escalated" : "answered");
}
