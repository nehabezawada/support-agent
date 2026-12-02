import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { chunkDoc, type Chunk } from "./chunking";
import { config, estimateCost } from "./config";
import { openai } from "./llm";
import { supabase } from "./store";
import type { RetrievedChunk } from "./types";

export async function embed(texts: string[]) {
  const res = await openai().embeddings.create({ model: config.embedModel, input: texts });
  return {
    vectors: res.data.map((d) => d.embedding),
    tokens: res.usage?.total_tokens ?? 0,
  };
}

export async function loadCorpus(): Promise<Chunk[]> {
  const dir = path.join(process.cwd(), "data", "policies");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const all: Chunk[] = [];
  for (const f of files) all.push(...chunkDoc(f, await readFile(path.join(dir, f), "utf8")));
  return all;
}

// ---- in-memory fallback index (used when Supabase isn't configured) ----
const g = globalThis as unknown as { __memIndex?: Promise<{ chunk: Chunk; v: number[] }[]> };
function memIndex() {
  g.__memIndex ??= (async () => {
    const chunks = await loadCorpus();
    const { vectors } = await embed(chunks.map((c) => c.content));
    return chunks.map((chunk, i) => ({ chunk, v: vectors[i] }));
  })().catch((e) => {
    g.__memIndex = undefined;
    throw e;
  });
  return g.__memIndex;
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
};

/**
 * Self-seeding: if the pgvector table is empty (fresh deploy, ingest script
 * never run), chunk + embed the bundled corpus and upsert it once.
 */
const gs = globalThis as unknown as { __seeded?: Promise<void> };
export async function ingestToSupabase() {
  const sb = supabase();
  if (!sb) throw new Error("Supabase not configured");
  const chunks = await loadCorpus();
  const { vectors } = await embed(chunks.map((c) => c.content));
  const { error } = await sb
    .from("documents")
    .upsert(chunks.map((c, i) => ({ ...c, embedding: vectors[i] })), { onConflict: "id" });
  if (error) throw new Error(`Ingest failed: ${error.message}`);
  return chunks.length;
}
function ensureSeeded() {
  gs.__seeded ??= (async () => {
    const sb = supabase()!;
    const { count, error } = await sb.from("documents").select("id", { count: "exact", head: true });
    if (error) throw new Error(`Vector table check failed: ${error.message}`);
    if (!count) await ingestToSupabase();
  })().catch((e) => {
    gs.__seeded = undefined;
    throw e;
  });
  return gs.__seeded;
}

export interface SearchResult {
  chunks: RetrievedChunk[];
  confident: boolean;
  level: "high" | "medium" | "low";
  topScore: number;
  embedTokens: number;
  embedCostUsd: number;
  backend: "pgvector" | "memory";
}

/**
 * Retrieves policy chunks. If the caller's tier is known, results are limited
 * to tier-agnostic docs + that tier's guide (so a Free user never gets
 * Enterprise-only instructions). Three confidence bands on the top score:
 *  high (>= RAG_HIGH_SCORE): answer from results
 *  medium (grey zone): answer only if the results literally answer the question
 *  low (< RAG_MIN_SCORE): never answer — escalate
 */
export async function searchPolicies(query: string, tier?: string | null): Promise<SearchResult> {
  const { vectors, tokens } = await embed([query]);
  const qv = vectors[0];
  let chunks: RetrievedChunk[];
  let backend: SearchResult["backend"];

  const sb = supabase();
  if (sb) {
    backend = "pgvector";
    await ensureSeeded();
    const { data, error } = await sb.rpc("match_documents", {
      query_embedding: qv,
      match_count: config.ragTopK,
      tier_filter: tier ?? null,
    });
    if (error) throw new Error(`Vector search failed: ${error.message}`);
    chunks = (data ?? []).map((r: Record<string, unknown>) => ({
      id: String(r.id),
      source: String(r.source),
      section: String(r.section),
      tier: String(r.tier),
      content: String(r.content),
      score: Number(r.similarity),
    }));
  } else {
    backend = "memory";
    const idx = await memIndex();
    chunks = idx
      .filter(({ chunk }) => chunk.tier === "all" || (!!tier && chunk.tier === tier))
      .map(({ chunk, v }) => ({ ...chunk, score: cosine(qv, v) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, config.ragTopK);
  }

  const topScore = chunks[0]?.score ?? 0;
  const level = topScore >= config.ragHighScore ? "high" : topScore >= config.ragMinScore ? "medium" : "low";
  return {
    chunks,
    topScore,
    level,
    confident: level !== "low",
    embedTokens: tokens,
    embedCostUsd: estimateCost(config.embedModel, tokens, 0),
    backend,
  };
}
