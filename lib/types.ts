// Shared between server and client.

export type Channel = "chat" | "voice";

export type StepKind = "llm" | "tool" | "rag" | "guardrail" | "system";
export type StepStatus = "running" | "done" | "error" | "retry";

export interface StepEvent {
  id: string;
  label: string;
  kind: StepKind;
  status: StepStatus;
  detail?: string;
  durationMs?: number;
}

export interface LlmCallTrace {
  model: string;
  purpose: string; // "agent" | "verifier" | "embedding" | "realtime"
  attempt: number;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  ttftMs?: number;
  costUsd: number;
  error?: string;
  prompt?: unknown; // messages sent (for the trace viewer)
}

export interface RetrievedChunk {
  id: string;
  source: string;
  section: string;
  tier: string;
  content: string;
  score: number;
}

export interface TurnTrace {
  turnId: string;
  channel: Channel;
  userText: string;
  startedAt: number;
  totalMs: number;
  ttftMs?: number;
  llmCalls: LlmCallTrace[];
  steps: StepEvent[];
  retrieval: RetrievedChunk[];
  totals: { promptTokens: number; completionTokens: number; costUsd: number };
  outcome: "answered" | "escalated" | "fallback" | "blocked";
}

/** Failure-injection switches surfaced in the UI for demoing resilience. */
export interface ChaosConfig {
  failTool?: string | null; // tool name that always errors
  slowTools?: boolean; // adds latency to every tool
  llmTimeout?: boolean; // primary model times out -> fallback model
  rateLimit?: boolean; // every model call is rate-limited -> graceful fallback
}

export type AgentEvent =
  | { type: "step"; step: StepEvent }
  | { type: "token"; text: string }
  | { type: "reset" } // discard partial text (a retry is about to re-stream)
  | { type: "llm"; call: LlmCallTrace }
  | { type: "retrieval"; chunks: RetrievedChunk[]; confident: boolean }
  | { type: "guardrail"; verdict: "escalated" | "ungrounded" | "blocked"; message: string }
  | { type: "fallback"; reason: string; message: string }
  | { type: "done"; trace: TurnTrace; finalText: string }
  | { type: "error"; message: string };

export interface StoredMessage {
  role: "user" | "assistant";
  channel: Channel;
  content: string;
  createdAt?: string;
}

export interface SessionState {
  verified?: { customerId: string; name: string; email: string };
  account?: {
    tier: "free" | "pro" | "enterprise";
    contractStatus: string;
    billingCycle: string | null;
  };
  ticketIds?: string[];
  failedVerifications?: number;
  /** Completed actions with confirmation ids, so later turns never have to recall/invent them. */
  actionLog?: { action: string; confirmation: string; at: string; detail?: string }[];
  policyCheckedForTier?: string; // tier the policy docs were last pulled for
  /** Per-session changes made by execute_action (the mock CRM itself is never mutated). */
  accountOverrides?: {
    tier?: "free" | "pro" | "enterprise";
    contractStatus?: "active" | "past_due" | "cancelled_pending" | "expired" | "paused";
    billingCycle?: "monthly" | "annual" | null;
    lastChargeDaysAgo?: number | null;
    lastChargeAmount?: number | null;
    pausedThisYear?: boolean;
    lastChargeRefunded?: boolean;
  };
}
