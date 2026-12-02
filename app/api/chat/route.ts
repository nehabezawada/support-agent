import { runChatTurn } from "@/lib/agent";
import type { AgentEvent, ChaosConfig } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Streams agent events to the browser as Server-Sent Events. */
export async function POST(req: Request) {
  const { sessionId, message, chaos } = (await req.json()) as {
    sessionId: string;
    message: string;
    chaos?: ChaosConfig;
  };
  if (!sessionId || typeof message !== "string")
    return Response.json({ error: "sessionId and message are required" }, { status: 400 });

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (e: AgentEvent) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
        } catch {
          /* client disconnected */
        }
      };
      const ping = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {}
      }, 10000);
      try {
        await runChatTurn({ sessionId, userText: message, chaos: chaos ?? {}, emit: send });
      } catch (e) {
        send({ type: "error", message: (e as Error).message });
      } finally {
        clearInterval(ping);
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
