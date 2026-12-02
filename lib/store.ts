import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config";
import type { SessionState, StoredMessage } from "./types";

let _sb: SupabaseClient | null | undefined;
export function supabase(): SupabaseClient | null {
  if (_sb === undefined) {
    _sb =
      config.supabaseUrl && config.supabaseKey
        ? createClient(config.supabaseUrl, config.supabaseKey, { auth: { persistSession: false } })
        : null;
  }
  return _sb;
}

// In-memory fallback (survives hot reloads in dev; per-instance on serverless).
type Mem = Map<string, { state: SessionState; messages: StoredMessage[] }>;
const g = globalThis as unknown as { __sessions?: Mem };
const mem: Mem = (g.__sessions ??= new Map());

export async function loadSession(
  id: string,
): Promise<{ state: SessionState; messages: StoredMessage[] }> {
  const sb = supabase();
  if (!sb) return mem.get(id) ?? { state: {}, messages: [] };

  const [{ data: s }, { data: msgs }] = await Promise.all([
    sb.from("sessions").select("state").eq("id", id).maybeSingle(),
    sb
      .from("messages")
      .select("role, channel, content, created_at")
      .eq("session_id", id)
      .order("created_at", { ascending: false })
      .limit(config.historyLimit),
  ]);
  return {
    state: (s?.state as SessionState) ?? {},
    messages: (msgs ?? [])
      .reverse()
      .map((m) => ({ role: m.role, channel: m.channel, content: m.content, createdAt: m.created_at })),
  };
}

async function ensureSession(id: string) {
  const sb = supabase();
  if (!sb) {
    if (!mem.has(id)) mem.set(id, { state: {}, messages: [] });
    return;
  }
  const { error } = await sb.from("sessions").upsert({ id }, { onConflict: "id", ignoreDuplicates: true });
  if (error) console.error("[store] ensureSession failed:", error.message);
}

export async function appendMessages(id: string, msgs: StoredMessage[]) {
  const clean = msgs.filter((m) => m.content.trim());
  if (!clean.length) return;
  await ensureSession(id);
  const sb = supabase();
  if (!sb) {
    mem.get(id)!.messages.push(...clean);
    return;
  }
  const { error } = await sb
    .from("messages")
    .insert(clean.map((m) => ({ session_id: id, role: m.role, channel: m.channel, content: m.content })));
  if (error) console.error("[store] appendMessages failed:", error.message);
}

export async function saveState(id: string, state: SessionState) {
  await ensureSession(id);
  const sb = supabase();
  if (!sb) {
    mem.get(id)!.state = state;
    return;
  }
  await sb.from("sessions").update({ state, updated_at: new Date().toISOString() }).eq("id", id);
}

export async function resetSession(id: string) {
  const sb = supabase();
  if (!sb) {
    mem.delete(id);
    return;
  }
  await sb.from("sessions").delete().eq("id", id);
}
