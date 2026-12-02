export interface Chunk {
  id: string;
  source: string;
  section: string;
  tier: string;
  content: string;
}

/** Parses the tiny `--- key: value ---` front-matter used in data/policies. */
export function parseDoc(raw: string) {
  const meta: Record<string, string> = {};
  let body = raw;
  const m = raw.match(/^---\n([\s\S]*?)\n---\n/);
  if (m) {
    for (const line of m[1].split("\n")) {
      const [k, ...rest] = line.split(":");
      if (k && rest.length) meta[k.trim()] = rest.join(":").trim();
    }
    body = raw.slice(m[0].length);
  }
  return { tier: meta.tier || "all", title: meta.title || "", body };
}

/**
 * Structure-aware chunking:
 *  1. One chunk per `##` section — policy docs are written so a section answers
 *     one question, so section boundaries are the natural semantic boundary.
 *  2. Each chunk is prefixed with its heading path ("Refund Policy > Enterprise
 *     contracts") so the embedding carries the context the section relies on.
 *  3. Sections longer than `maxChars` are packed by paragraph with one
 *     paragraph of overlap so no rule is split from its condition.
 */
export function chunkDoc(source: string, raw: string, maxChars = 1200): Chunk[] {
  const { tier, title, body } = parseDoc(raw);
  const chunks: Chunk[] = [];
  let docTitle = title;
  let section = "";
  let buf: string[] = [];

  const flush = () => {
    const text = buf.join("\n").trim();
    buf = [];
    if (!text) return;
    const heading = [docTitle, section].filter(Boolean).join(" > ");
    const paras = text.split(/\n\s*\n/);
    const pieces: string[] = [];
    let cur: string[] = [];
    for (const p of paras) {
      if (cur.join("\n\n").length + p.length > maxChars && cur.length) {
        pieces.push(cur.join("\n\n"));
        cur = [cur[cur.length - 1]]; // overlap
      }
      cur.push(p);
    }
    if (cur.length) pieces.push(cur.join("\n\n"));
    pieces.forEach((piece, i) => {
      const slug = `${source.replace(/\.md$/, "")}#${section || "intro"}#${i}`
        .toLowerCase()
        .replace(/[^a-z0-9#-]+/g, "-");
      chunks.push({ id: slug, source, section: heading, tier, content: `${heading}\n\n${piece}` });
    });
  };

  for (const line of body.split("\n")) {
    const h1 = line.match(/^#\s+(.*)/);
    const h2 = line.match(/^##\s+(.*)/);
    if (h1) {
      flush();
      docTitle = h1[1].trim();
      section = "";
    } else if (h2) {
      flush();
      section = h2[1].trim();
    } else {
      buf.push(line);
    }
  }
  flush();
  return chunks;
}
