import { appendMessages, loadSession, resetSession } from "@/lib/store";
import type { StoredMessage } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return Response.json({ error: "id required" }, { status: 400 });
  return Response.json(await loadSession(id));
}

/** Appends voice transcripts so chat and voice share one memory. */
export async function POST(req: Request) {
  const { sessionId, messages } = (await req.json()) as { sessionId: string; messages: StoredMessage[] };
  if (!sessionId || !Array.isArray(messages)) return Response.json({ error: "bad request" }, { status: 400 });
  await appendMessages(
    sessionId,
    messages
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .map((m) => ({ role: m.role, channel: "voice", content: m.content.slice(0, 4000) })),
  );
  return Response.json({ ok: true });
}

export async function DELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (id) await resetSession(id);
  return Response.json({ ok: true });
}
