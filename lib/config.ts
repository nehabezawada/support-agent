const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  chatModel: process.env.OPENAI_CHAT_MODEL || "gpt-4o-mini",
  fallbackModel: process.env.OPENAI_FALLBACK_MODEL || "gpt-4.1-mini",
  verifierModel: process.env.OPENAI_VERIFIER_MODEL || "gpt-4o-mini",
  embedModel: process.env.OPENAI_EMBED_MODEL || "text-embedding-3-small",
  realtimeModel: process.env.OPENAI_REALTIME_MODEL || "gpt-realtime",
  realtimeVoice: process.env.OPENAI_REALTIME_VOICE || "marin",
  transcribeModel: process.env.OPENAI_TRANSCRIBE_MODEL || "gpt-4o-mini-transcribe",
  ragMinScore: num(process.env.RAG_MIN_SCORE, 0.3), // below: always escalate
  ragHighScore: num(process.env.RAG_HIGH_SCORE, 0.4), // at/above: high confidence
  ragTopK: 4,
  verifyGrounding: (process.env.VERIFY_GROUNDING ?? "true") !== "false",
  llmTimeoutMs: num(process.env.LLM_TIMEOUT_MS, 20000),
  llmMaxRetries: num(process.env.LLM_MAX_RETRIES, 2),
  toolTimeoutMs: 6000,
  maxAgentIterations: 6,
  historyLimit: 20,
  supabaseUrl: process.env.SUPABASE_URL,
  supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
};

/**
 * USD per 1M tokens [input, output]. Estimates for the cost meter only —
 * check current OpenAI pricing and adjust if needed.
 */
export const PRICES: Record<string, [number, number]> = {
  "gpt-4o-mini": [0.15, 0.6],
  "gpt-4.1-mini": [0.4, 1.6],
  "gpt-4.1-nano": [0.1, 0.4],
  "gpt-4o": [2.5, 10],
  "gpt-4.1": [2, 8],
  "text-embedding-3-small": [0.02, 0],
  "text-embedding-3-large": [0.13, 0],
  // Realtime: blended audio pricing estimate
  "gpt-realtime": [32, 64],
};

export function estimateCost(model: string, inTok: number, outTok: number): number {
  const key = Object.keys(PRICES).find((k) => model.startsWith(k)) ?? "gpt-4o-mini";
  const [i, o] = PRICES[key];
  return (inTok * i + outTok * o) / 1_000_000;
}
