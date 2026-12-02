/**
 * Chunks data/policies/*.md, embeds them, and upserts into Supabase pgvector.
 *   npm run ingest
 * Requires OPENAI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (reads .env.local / .env).
 */
import { existsSync, readFileSync } from "node:fs";

for (const f of [".env.local", ".env"]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

async function main() {
  const { loadCorpus, embed } = await import("../lib/rag");
  const { supabase } = await import("../lib/store");
  const sb = supabase();
  if (!sb) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");

  const chunks = await loadCorpus();
  console.log(`Chunked ${chunks.length} sections from data/policies`);
  const { vectors, tokens } = await embed(chunks.map((c) => c.content));
  console.log(`Embedded (${tokens} tokens)`);

  const ids = chunks.map((c) => c.id);
  const { error: delErr } = await sb.from("documents").delete().not("id", "in", `(${ids.map((i) => `"${i}"`).join(",")})`);
  if (delErr) console.warn("Cleanup warning:", delErr.message);

  const { error } = await sb.from("documents").upsert(
    chunks.map((c, i) => ({ ...c, embedding: vectors[i] })),
    { onConflict: "id" },
  );
  if (error) throw error;
  for (const c of chunks) console.log(`  ✓ [${c.tier}] ${c.section}`);
  console.log("Done.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
