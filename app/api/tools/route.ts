import { config } from "@/lib/config";
import { loadSession, saveState } from "@/lib/store";
import { runTool, TOOL_DEFS } from "@/lib/tools";
import type { ChaosConfig } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Tool executor for the voice channel. The Realtime model decides to call a
 * tool in the browser's data channel; the browser forwards it here so voice
 * and chat share the exact same tools, guardrails and session state.
 */
export async function POST(req: Request) {
  const { sessionId, name, args, chaos } = (await req.json()) as {
    sessionId: string;
    name: string;
    args: string;
    chaos?: ChaosConfig;
  };
  if (!TOOL_DEFS.some((t) => t.name === name)) return Response.json({ error: "unknown tool" }, { status: 400 });

  const session = await loadSession(sessionId);
  const out = await runTool(name, args, { state: session.state, chaos: chaos ?? {} });
  await saveState(sessionId, session.state).catch(() => {});

  // Voice gets the same grounding rule as chat: low confidence ⇒ escalate.
  return Response.json({
    ok: out.ok,
    output: out.output,
    durationMs: out.durationMs,
    attempts: out.attempts,
    retrieval: out.retrieval,
    embedModel: config.embedModel,
  });
}
