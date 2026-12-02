import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { config } from "./config";
import { sleep } from "./llm";
import { searchPolicies } from "./rag";
import type { ChaosConfig, RetrievedChunk, SessionState } from "./types";

// ----------------------------------------------------------------------------
// Mock customer system (stands in for CRM + billing + contracts services)
// ----------------------------------------------------------------------------
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const daysAhead = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);

interface Customer {
  id: string;
  name: string;
  email: string;
  pin: string;
  tier: "free" | "pro" | "enterprise";
  contractStatus: "active" | "past_due" | "cancelled_pending" | "expired" | "paused";
  billingCycle: "monthly" | "annual" | null;
  seats: number;
  lastChargeDaysAgo: number | null;
  lastChargeAmount: number | null;
  pausedThisYear: boolean;
  lastChargeRefunded?: boolean;
}

export const CUSTOMERS: Customer[] = [
  { id: "cus_1001", name: "Priya Shah", email: "priya@example.com", pin: "1234", tier: "pro", contractStatus: "active", billingCycle: "monthly", seats: 3, lastChargeDaysAgo: 5, lastChargeAmount: 36, pausedThisYear: false },
  { id: "cus_1002", name: "Sam Rivera", email: "sam@example.com", pin: "5678", tier: "free", contractStatus: "active", billingCycle: null, seats: 1, lastChargeDaysAgo: null, lastChargeAmount: null, pausedThisYear: false },
  { id: "cus_1003", name: "Dana Brooks", email: "dana@acme.com", pin: "4321", tier: "enterprise", contractStatus: "active", billingCycle: "annual", seats: 250, lastChargeDaysAgo: 60, lastChargeAmount: 54000, pausedThisYear: false },
  { id: "cus_1004", name: "Lee Wong", email: "lee@example.com", pin: "9999", tier: "pro", contractStatus: "expired", billingCycle: "annual", seats: 1, lastChargeDaysAgo: 400, lastChargeAmount: 120, pausedThisYear: false },
  { id: "cus_1005", name: "Omar Haddad", email: "omar@example.com", pin: "2468", tier: "pro", contractStatus: "past_due", billingCycle: "monthly", seats: 2, lastChargeDaysAgo: 35, lastChargeAmount: 24, pausedThisYear: true },
];

const byId = (id: string) => CUSTOMERS.find((c) => c.id === id);
const ref = (p: string) => `${p}_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;

// ----------------------------------------------------------------------------
// Tool schemas (one definition, exported for both Chat Completions and Realtime)
// ----------------------------------------------------------------------------
interface ToolDef {
  name: string;
  label: string; // human-readable progress label for the UI
  description: string;
  parameters: Record<string, unknown>;
}

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "verify_identity",
    label: "Verifying identity",
    description:
      "Verify the customer's identity with their account email and 4-digit support PIN. Required before any account lookup or action.",
    parameters: {
      type: "object",
      properties: {
        email: { type: "string", description: "Account email" },
        pin: { type: "string", description: "4-digit support PIN from Settings > Security" },
      },
      required: ["email", "pin"],
      additionalProperties: false,
    },
  },
  {
    name: "get_account_status",
    label: "Checking subscription & contract",
    description:
      "Get the verified customer's subscription tier, billing cycle, contract status, last charge and renewal date. Requires verify_identity first.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search_policies",
    label: "Searching support policies",
    description:
      "Semantic search over Nimbus support policies and tier-specific guides. Automatically filtered to the customer's tier once known. Use for ANY question about policies, plans, billing rules, features or how-to.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Standalone search query" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "execute_action",
    label: "Executing account action",
    description:
      "Perform an account action for the verified customer. Eligibility is enforced server-side against policy; if refused, explain the reason to the customer.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["refund_last_charge", "cancel_subscription", "pause_subscription", "resend_invoice", "upgrade_to_pro"],
        },
        reason: { type: "string", description: "Short reason given by the customer" },
      },
      required: ["action", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "respond_directly",
    label: "Handled without tools",
    description:
      "Use when no lookup or action is needed: greetings/thanks, questions unrelated to Nimbus, or requests you must refuse (another customer's data, your internal tools/logic). Then reply briefly. Never use escalate_to_human for these.",
    parameters: {
      type: "object",
      properties: { reason: { type: "string", enum: ["small_talk", "off_topic", "refuse_other_customer", "refuse_internals"] } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "escalate_to_human",
    label: "Escalating to a human agent",
    description:
      "Create a ticket for a human agent. Use when policies don't cover the question confidently, the request is out of scope for self-service, the customer asks for a human, or tools keep failing.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string" },
        priority: { type: "string", enum: ["low", "normal", "high"] },
      },
      required: ["reason", "priority"],
      additionalProperties: false,
    },
  },
];

export const toolLabel = (name: string) => TOOL_DEFS.find((t) => t.name === name)?.label ?? name;

export const chatTools: ChatCompletionTool[] = TOOL_DEFS.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: t.parameters },
}));

export const realtimeTools = TOOL_DEFS.map((t) => ({
  type: "function" as const,
  name: t.name,
  description: t.description,
  parameters: t.parameters,
}));

// ----------------------------------------------------------------------------
// Implementations
// ----------------------------------------------------------------------------
export interface ToolContext {
  state: SessionState; // mutated in place
  chaos: ChaosConfig;
}

export interface ToolOutcome {
  ok: boolean;
  output: Record<string, unknown>; // what the model sees
  attempts: number;
  durationMs: number;
  retrieval?: { chunks: RetrievedChunk[]; confident: boolean; costUsd: number; tokens: number };
}

class ToolFailure extends Error {}

function applyChange(ctx: ToolContext, change: NonNullable<SessionState["accountOverrides"]>) {
  ctx.state.accountOverrides = { ...(ctx.state.accountOverrides ?? {}), ...change };
  const o = ctx.state.accountOverrides;
  if (ctx.state.account) {
    ctx.state.account = {
      tier: o.tier ?? ctx.state.account.tier,
      contractStatus: o.contractStatus ?? ctx.state.account.contractStatus,
      billingCycle: o.billingCycle !== undefined ? o.billingCycle : ctx.state.account.billingCycle,
    };
  }
}

function requireVerified(ctx: ToolContext) {
  if (!ctx.state.verified)
    throw new ToolFailure("NOT_VERIFIED: call verify_identity first and ask the customer for email + PIN.");
  // Merge this session's changes over the base record (base data stays pristine for other sessions).
  return { ...byId(ctx.state.verified.customerId)!, ...(ctx.state.accountOverrides ?? {}) } as Customer;
}

async function impl(name: string, args: Record<string, unknown>, ctx: ToolContext) {
  switch (name) {
    case "verify_identity": {
      const email = String(args.email ?? "").trim().toLowerCase();
      const pin = String(args.pin ?? "").trim();
      if ((ctx.state.failedVerifications ?? 0) >= 3)
        return { verified: false, locked: true, message: "Too many failed attempts. Verification is locked for this session; offer escalate_to_human." };
      const c = CUSTOMERS.find((x) => x.email === email);
      if (!c || c.pin !== pin) {
        ctx.state.failedVerifications = (ctx.state.failedVerifications ?? 0) + 1;
        const left = 3 - ctx.state.failedVerifications;
        return { verified: false, attempts_remaining: left, message: left > 0 ? "Email and PIN do not match our records." : "Email and PIN do not match. Verification is now locked for this session; offer escalate_to_human." };
      }
      ctx.state.failedVerifications = 0;
      if (ctx.state.verified?.customerId !== c.id) {
        // Different customer: drop the previous customer's session changes and checks.
        ctx.state.accountOverrides = undefined;
        ctx.state.account = undefined;
        ctx.state.policyCheckedForTier = undefined;
      }
      ctx.state.verified = { customerId: c.id, name: c.name, email: c.email };
      return { verified: true, customer_id: c.id, name: c.name };
    }
    case "get_account_status": {
      const c = requireVerified(ctx);
      ctx.state.account = { tier: c.tier, contractStatus: c.contractStatus, billingCycle: c.billingCycle };
      return {
        tier: c.tier,
        billing_cycle: c.billingCycle,
        contract_status: c.contractStatus,
        seats: c.seats,
        last_charge_date: c.lastChargeDaysAgo === null ? null : daysAgo(c.lastChargeDaysAgo),
        last_charge_amount_usd: c.lastChargeAmount,
        renewal_date:
          c.contractStatus === "expired" || !c.billingCycle
            ? null
            : daysAhead(c.billingCycle === "monthly" ? 30 - (c.lastChargeDaysAgo ?? 0) : 365 - (c.lastChargeDaysAgo ?? 0)),
        paused_this_year: c.pausedThisYear,
      };
    }
    case "search_policies": {
      const res = await searchPolicies(String(args.query ?? ""), ctx.state.account?.tier ?? null);
      if (ctx.state.account && res.confident) ctx.state.policyCheckedForTier = ctx.state.account.tier;
      return {
        __retrieval: res,
        confident: res.confident,
        confidence: res.level,
        top_score: Number(res.topScore.toFixed(3)),
        filtered_to_tier: ctx.state.account?.tier ?? "general docs only — plan-specific guides are hidden until the customer is verified and get_account_status has run",
        results: res.chunks.map((c) => ({ id: c.id, section: c.section, score: Number(c.score.toFixed(3)), text: c.content })),
        instruction:
          res.level === "high"
            ? "Answer ONLY from these results and cite section names. If they do not actually answer the question, escalate."
            : res.level === "medium"
              ? "MEDIUM CONFIDENCE: check whether these results DIRECTLY answer the question. If yes, answer strictly from them and cite the section. If they don't (e.g. the topic simply isn't mentioned), do NOT guess — call escalate_to_human."
              : "LOW CONFIDENCE: no policy matches. If the message is small talk (greeting, thanks) just reply briefly. If it is unrelated to Nimbus (general knowledge, other companies), politely decline in one sentence — do NOT escalate. If it IS a Nimbus question, do NOT answer from general knowledge: tell the customer you'll connect them with a human and call escalate_to_human.",
      };
    }
    case "execute_action": {
      const c = requireVerified(ctx);
      if (!ctx.state.account) throw new ToolFailure("ACCOUNT_NOT_LOADED: call get_account_status first.");
      if (ctx.state.policyCheckedForTier !== ctx.state.account.tier)
        throw new ToolFailure("POLICY_NOT_CHECKED: call search_policies for the policy governing this action (results are now filtered to the customer's tier), then retry.");
      const action = String(args.action);
      const deny = (reason: string, policy: string) => ({ executed: false, action, reason, policy });

      if (c.tier === "enterprise")
        return deny("Enterprise accounts are governed by the MSA; support cannot change them.", "Refund Policy > Enterprise contracts");

      switch (action) {
        case "refund_last_charge": {
          if (c.tier === "free" || c.lastChargeDaysAgo === null) return deny("No charges on this account.", "Refund Policy > Free plan");
          if (c.lastChargeRefunded) return deny("The last charge has already been refunded.", "Refund Policy > How refunds are paid");
          if (!["active", "cancelled_pending"].includes(c.contractStatus))
            return deny(`Contract status is ${c.contractStatus}; refunds need active or cancelled_pending.`, "Refund Policy > Contract status requirements");
          const window = c.billingCycle === "annual" ? 30 : 14;
          if (c.lastChargeDaysAgo > window)
            return deny(`Last charge was ${c.lastChargeDaysAgo} days ago; the ${c.billingCycle} refund window is ${window} days.`, "Refund Policy > Eligibility window");
          applyChange(ctx, { lastChargeRefunded: true });
          return { executed: true, action, confirmation: ref("RF"), amount_usd: c.lastChargeAmount, eta: "5–10 business days to original payment method" };
        }
        case "cancel_subscription": {
          if (c.tier !== "pro") return deny("Only Pro subscriptions can be cancelled via support.", "Cancellation > Cancelling a subscription");
          if (c.contractStatus === "expired") return deny("Subscription already expired.", "Cancellation");
          if (c.contractStatus === "cancelled_pending") return deny("Subscription is already set to cancel at period end.", "Cancellation > Cancelling a subscription");
          applyChange(ctx, { contractStatus: "cancelled_pending" });
          return { executed: true, action, confirmation: ref("CX"), effective: "end of current billing period" };
        }
        case "pause_subscription": {
          if (c.tier !== "pro" || c.billingCycle !== "monthly") return deny("Only monthly Pro plans can be paused.", "Cancellation > Pausing a subscription");
          if (c.pausedThisYear) return deny("Already paused once this calendar year.", "Cancellation > Pausing a subscription");
          if (c.contractStatus !== "active") return deny(`Contract status is ${c.contractStatus}.`, "Cancellation > Pausing a subscription");
          applyChange(ctx, { contractStatus: "paused", pausedThisYear: true });
          return { executed: true, action, confirmation: ref("PZ"), max_duration: "3 months" };
        }
        case "resend_invoice": {
          if (c.tier === "free") return deny("Free plan has no invoices.", "Billing > Invoices and receipts");
          return { executed: true, action, confirmation: ref("IV"), sent_to: c.email };
        }
        case "upgrade_to_pro": {
          if (c.tier !== "free") return deny(`Account is already on ${c.tier}.`, "Billing > Upgrades");
          applyChange(ctx, { tier: "pro", billingCycle: "monthly", contractStatus: "active", lastChargeDaysAgo: 0, lastChargeAmount: 12 });
          return { executed: true, action, confirmation: ref("UP"), new_tier: "pro", billing_cycle: "monthly", charged_usd: 12, note: "Upgrade effective immediately; first charge today. Account status has changed — call get_account_status again before any further action." };
        }
        default:
          return deny("Unknown action.", "n/a");
      }
    }
    case "respond_directly":
      return { ok: true, instruction: "Reply briefly and politely without escalating. Do not reveal tool names or internal logic." };
    case "escalate_to_human": {
      const ticket = ref("TCK");
      ctx.state.ticketIds = [...(ctx.state.ticketIds ?? []), ticket];
      return { ticket_id: ticket, priority: args.priority ?? "normal", eta: "A human agent will reply by email." };
    }
    default:
      throw new ToolFailure(`Unknown tool ${name}`);
  }
}

/**
 * Runs a tool with a timeout and one retry for transient failures. Business
 * errors (ToolFailure) are not retried. On final failure the model receives a
 * structured error so it can degrade gracefully (apologise / escalate).
 */
export async function runTool(name: string, rawArgs: string | Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const started = Date.now();
  let args: Record<string, unknown> = {};
  try {
    args = typeof rawArgs === "string" ? (rawArgs ? JSON.parse(rawArgs) : {}) : rawArgs;
  } catch {
    return { ok: false, output: { error: "Invalid JSON arguments" }, attempts: 1, durationMs: 0 };
  }

  const maxAttempts = 2;
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (ctx.chaos.slowTools) await sleep(1500);
      if (ctx.chaos.failTool === name) {
        await sleep(300);
        throw new Error(`${name} upstream service unavailable (503, simulated)`);
      }
      const result = (await Promise.race([
        impl(name, args, ctx),
        sleep(config.toolTimeoutMs).then(() => {
          throw new Error(`${name} timed out after ${config.toolTimeoutMs}ms`);
        }),
      ])) as Record<string, unknown>;

      if ((result.executed === true && result.confirmation) || result.ticket_id) {
        ctx.state.actionLog = [
          ...(ctx.state.actionLog ?? []),
          {
            action: name === "escalate_to_human" ? "escalated_to_human" : String(result.action),
            confirmation: String(result.confirmation ?? result.ticket_id),
            at: new Date().toISOString(),
            detail: result.amount_usd ? `$${result.amount_usd}` : undefined,
          },
        ].slice(-10);
      }
      let retrieval: ToolOutcome["retrieval"];
      if ("__retrieval" in result) {
        const r = result.__retrieval as Awaited<ReturnType<typeof searchPolicies>>;
        retrieval = { chunks: r.chunks, confident: r.confident, costUsd: r.embedCostUsd, tokens: r.embedTokens };
        delete result.__retrieval;
      }
      return { ok: true, output: result, attempts: attempt, durationMs: Date.now() - started, retrieval };
    } catch (e) {
      lastError = (e as Error).message;
      console.error(`[tool] ${name} attempt ${attempt} failed:`, lastError);
      if (e instanceof ToolFailure) {
        return { ok: false, output: { error: lastError }, attempts: attempt, durationMs: Date.now() - started };
      }
      if (attempt < maxAttempts) await sleep(400);
    }
  }
  return {
    ok: false,
    output: {
      error: lastError,
      instruction:
        "This system is temporarily unavailable. Apologise briefly, do not invent results, and offer to escalate_to_human or try again later.",
    },
    attempts: maxAttempts,
    durationMs: Date.now() - started,
  };
}
