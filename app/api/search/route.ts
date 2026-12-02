import { config } from "@/lib/config";
import { searchPolicies } from "@/lib/rag";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Debug/inspection endpoint: GET /api/search?q=...&tier=pro — shows retrieval scores vs. the confidence threshold. */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const q = (u.searchParams.get("q") ?? "").slice(0, 300);
  if (!q) return Response.json({ error: "q required" }, { status: 400 });
  const r = await searchPolicies(q, u.searchParams.get("tier"));
  return Response.json({
    query: q,
    thresholds: { low: config.ragMinScore, high: config.ragHighScore },
    confidence: r.level,
    backend: r.backend,
    results: r.chunks.map((c) => ({ section: c.section, tier: c.tier, score: Number(c.score.toFixed(3)) })),
  });
}
