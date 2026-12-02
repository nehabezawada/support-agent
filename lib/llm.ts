import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { config, estimateCost } from "./config";
import type { AgentEvent, ChaosConfig, LlmCallTrace } from "./types";

let _client: OpenAI | null = null;
export function openai() {
  if (!_client) _client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, maxRetries: 0 });
  return _client;
}

export type LlmErrorKind = "timeout" | "rate_limit" | "server" | "fatal";

export class LlmError extends Error {
  constructor(public kind: LlmErrorKind, message: string) {
    super(message);
  }
  get retryable() {
    return this.kind !== "fatal";
  }
}

function classify(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  const e = err as { status?: number; name?: string; message?: string; code?: string; error?: { code?: string } };
  console.error("[llm] upstream error", e?.status, e?.code ?? e?.error?.code, e?.message);
  if (e?.name === "AbortError" || /abort|timed? ?out/i.test(e?.message ?? ""))
    return new LlmError("timeout", "LLM request timed out");
  // 429 + insufficient_quota is a billing problem, not a transient rate limit — don't retry.
  if (e?.status === 429 && /insufficient_quota|quota/i.test(`${e?.code} ${e?.error?.code} ${e?.message}`))
    return new LlmError("fatal", "OpenAI account has no remaining credit (insufficient_quota)");
  if (e?.status === 404 || /model.*(not exist|not found|does not have access)/i.test(e?.message ?? ""))
    return new LlmError("server", `Model unavailable: ${e?.message}`); // retryable → falls back to other model
  if (e?.status === 429) return new LlmError("rate_limit", "Rate limited by upstream LLM");
  if (e?.status && e.status >= 500) return new LlmError("server", `Upstream error ${e.status}`);
  if (e?.status === 401) return new LlmError("fatal", "Invalid OpenAI API key");
  return new LlmError("fatal", e?.message || "Unknown LLM error");
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

interface StreamResult {
  content: string;
  toolCalls: ToolCall[];
  promptTokens: number;
  completionTokens: number;
  ttftMs?: number;
  latencyMs: number;
}

async function streamOnce(
  model: string,
  messages: ChatCompletionMessageParam[],
  tools: ChatCompletionTool[] | undefined,
  onToken: (t: string) => void,
  chaos: ChaosConfig,
  isPrimary: boolean,
  toolChoice?: "auto" | "required",
): Promise<StreamResult> {
  const started = Date.now();

  // --- simulated failures for the resilience demo ---
  if (chaos.rateLimit) {
    await sleep(150);
    throw new LlmError("rate_limit", "429 Too Many Requests (simulated)");
  }
  if (chaos.llmTimeout && isPrimary) {
    await sleep(1200);
    throw new LlmError("timeout", "LLM request timed out (simulated)");
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.llmTimeoutMs);
  try {
    const stream = await openai().chat.completions.create(
      {
        model,
        messages,
        tools,
        ...(tools && toolChoice ? { tool_choice: toolChoice } : {}),
        temperature: 0.2,
        stream: true,
        stream_options: { include_usage: true },
      },
      { signal: ctrl.signal },
    );

    let content = "";
    let ttftMs: number | undefined;
    const calls = new Map<number, ToolCall>();
    let promptTokens = 0;
    let completionTokens = 0;

    for await (const chunk of stream) {
      if (chunk.usage) {
        promptTokens = chunk.usage.prompt_tokens;
        completionTokens = chunk.usage.completion_tokens;
      }
      const delta = chunk.choices[0]?.delta;
      if (!delta) continue;
      if (ttftMs === undefined && (delta.content || delta.tool_calls)) ttftMs = Date.now() - started;
      if (delta.content) {
        content += delta.content;
        onToken(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { id: "", name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        calls.set(tc.index, cur);
      }
    }
    return {
      content,
      toolCalls: [...calls.values()],
      promptTokens,
      completionTokens,
      ttftMs,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    throw classify(err);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Streams a chat completion with: per-call timeout, exponential backoff on
 * retryable errors (timeouts, 429s, 5xx), then a fallback model. Emits trace
 * events for every attempt so the observability drawer shows retries.
 * Throws LlmError only when every model/attempt has failed.
 */
export async function resilientChat(opts: {
  messages: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];
  emit: (e: AgentEvent) => void;
  onToken: (t: string) => void;
  chaos: ChaosConfig;
  purpose: string;
  toolChoice?: "auto" | "required";
}): Promise<StreamResult & { model: string }> {
  const models = [config.chatModel, config.fallbackModel].filter(
    (m, i, a) => a.indexOf(m) === i,
  );
  let lastErr: LlmError | null = null;

  for (const [mi, model] of models.entries()) {
    for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
      let streamedAny = false;
      try {
        const res = await streamOnce(
          model,
          opts.messages,
          opts.tools,
          (t) => {
            streamedAny = true;
            opts.onToken(t);
          },
          opts.chaos,
          mi === 0,
          opts.toolChoice,
        );
        const call: LlmCallTrace = {
          model,
          purpose: opts.purpose,
          attempt: attempt + 1,
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          latencyMs: res.latencyMs,
          ttftMs: res.ttftMs,
          costUsd: estimateCost(model, res.promptTokens, res.completionTokens),
          prompt: opts.messages,
        };
        opts.emit({ type: "llm", call });
        return { ...res, model };
      } catch (e) {
        const err = classify(e);
        lastErr = err;
        if (streamedAny) opts.emit({ type: "reset" });
        opts.emit({
          type: "llm",
          call: {
            model,
            purpose: opts.purpose,
            attempt: attempt + 1,
            promptTokens: 0,
            completionTokens: 0,
            latencyMs: 0,
            costUsd: 0,
            error: err.message,
          },
        });
        if (!err.retryable) throw err;
        // Timeouts on the primary model: switch to the fallback model straight
        // away rather than burning more time on retries.
        if (err.kind === "timeout" && mi === 0) break;
        if (attempt < config.llmMaxRetries) {
          const backoff = 400 * 2 ** attempt + Math.random() * 200;
          opts.emit({
            type: "step",
            step: {
              id: `retry-${model}-${attempt}-${Date.now()}`,
              label: `${err.kind === "rate_limit" ? "Rate limited" : "Upstream error"} — retrying ${model} in ${Math.round(backoff)}ms`,
              kind: "system",
              status: "retry",
              detail: err.message,
            },
          });
          await sleep(backoff);
        }
      }
    }
    if (mi < models.length - 1) {
      opts.emit({
        type: "step",
        step: {
          id: `fallback-model-${Date.now()}`,
          label: `Switching to fallback model ${models[mi + 1]}`,
          kind: "system",
          status: "retry",
          detail: lastErr?.message,
        },
      });
    }
  }
  throw lastErr ?? new LlmError("fatal", "All models failed");
}

/** Small non-streaming JSON call (used by the grounding verifier). */
export async function jsonCall<T>(
  model: string,
  system: string,
  user: string,
): Promise<{ data: T; trace: LlmCallTrace }> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await openai().chat.completions.create(
      {
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      },
      { signal: ctrl.signal },
    );
    const pt = res.usage?.prompt_tokens ?? 0;
    const ct = res.usage?.completion_tokens ?? 0;
    return {
      data: JSON.parse(res.choices[0]?.message?.content || "{}") as T,
      trace: {
        model,
        purpose: "verifier",
        attempt: 1,
        promptTokens: pt,
        completionTokens: ct,
        latencyMs: Date.now() - started,
        costUsd: estimateCost(model, pt, ct),
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
