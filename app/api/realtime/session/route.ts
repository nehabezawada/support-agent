import { config } from "@/lib/config";
import { historyForVoice, systemPrompt } from "@/lib/prompts";
import { loadSession } from "@/lib/store";
import { realtimeTools } from "@/lib/tools";
import type { ChaosConfig } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Mints a short-lived Realtime client secret. The browser then connects to
 * OpenAI directly over WebRTC (low latency, built-in echo cancellation and
 * server-side barge-in). The session is primed with the same system prompt,
 * tools, and the shared chat history, so switching channels keeps context.
 */
export async function POST(req: Request) {
  const { sessionId, chaos } = (await req.json()) as { sessionId: string; chaos?: ChaosConfig };
  if (!process.env.OPENAI_API_KEY) return Response.json({ error: "OPENAI_API_KEY not set" }, { status: 500 });
  if (chaos?.rateLimit)
    return Response.json({ error: "Voice is rate-limited right now (simulated)", kind: "rate_limit" }, { status: 429 });

  const session = await loadSession(sessionId);
  const instructions = systemPrompt(session.state, "voice") + historyForVoice(session.messages);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
      method: "POST",
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        expires_after: { anchor: "created_at", seconds: 600 },
        session: {
          type: "realtime",
          model: config.realtimeModel,
          instructions,
          tools: realtimeTools,
          tool_choice: "auto",
          audio: {
            input: {
              transcription: { model: config.transcribeModel, language: "en" },
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: 500,
                create_response: true,
                interrupt_response: true,
              },
            },
            output: { voice: config.realtimeVoice },
          },
        },
      }),
    });
    const data = await r.json();
    if (!r.ok) {
      return Response.json(
        { error: data?.error?.message ?? "Failed to create realtime session", kind: r.status === 429 ? "rate_limit" : "upstream" },
        { status: r.status },
      );
    }
    return Response.json({ clientSecret: data.value, expiresAt: data.expires_at, model: config.realtimeModel, historyCount: session.messages.length });
  } catch (e) {
    return Response.json({ error: (e as Error).name === "AbortError" ? "Realtime session request timed out" : (e as Error).message, kind: (e as Error).name === "AbortError" ? "timeout" : "upstream" }, { status: 504 });
  } finally {
    clearTimeout(timer);
  }
}
