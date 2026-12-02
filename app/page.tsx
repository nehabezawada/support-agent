"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEvent, Channel, ChaosConfig, StepEvent, StoredMessage, TurnTrace } from "@/lib/types";
import { ObservabilityDrawer } from "./components/Drawer";
import { useRealtime, type VoiceHandlers } from "./components/useRealtime";
import { Waveform } from "./components/Waveform";

interface UiMessage {
  id: string;
  role: "user" | "assistant";
  channel: Channel;
  text: string;
  steps: StepEvent[];
  status: "streaming" | "done";
  flags: string[];
}

const TOOL_NAMES = ["verify_identity", "get_account_status", "search_policies", "execute_action", "escalate_to_human"]; // respond_directly is a no-op, not worth failing
const LABELS: Record<string, string> = {
  verify_identity: "Verifying identity",
  get_account_status: "Checking subscription & contract",
  search_policies: "Searching support policies",
  execute_action: "Executing account action",
  escalate_to_human: "Escalating to a human agent",
  respond_directly: "Handled without tools",
};

const SUGGESTIONS = [
  "What's the refund window for annual Pro plans?",
  "I'd like a refund for my last charge. Email priya@example.com, PIN 1234.",
  "Please cancel my subscription — lee@example.com, PIN 9999.",
  "Can I pause my plan? omar@example.com, PIN 2468",
  "Do you offer student discounts?",
  "What's the capital of France?",
];

const DEMO_ACCOUNTS = [
  ["priya@example.com", "1234", "Pro · monthly · active · charged 5d ago"],
  ["sam@example.com", "5678", "Free"],
  ["dana@acme.com", "4321", "Enterprise"],
  ["lee@example.com", "9999", "Pro · annual · expired"],
  ["omar@example.com", "2468", "Pro · past due · paused this year"],
];

const uid = () => Math.random().toString(36).slice(2, 10);

/** Minimal, safe inline markdown: **bold** only (rendered as React nodes, no HTML injection). */
function renderInline(text: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? <strong key={i}>{part.slice(2, -2)}</strong> : part,
  );
}

function newTrace(turnId: string, channel: Channel, userText: string): TurnTrace {
  return {
    turnId,
    channel,
    userText,
    startedAt: Date.now(),
    totalMs: 0,
    llmCalls: [],
    steps: [],
    retrieval: [],
    totals: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
    outcome: "answered",
  };
}

export default function Home() {
  const [sessionId, setSessionId] = useState("");
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [traces, setTraces] = useState<TurnTrace[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Channel>("chat");
  const [drawer, setDrawer] = useState(false);
  const [chaosOpen, setChaosOpen] = useState(false);
  const [chaos, setChaos] = useState<ChaosConfig>({});
  const [banner, setBanner] = useState<{ kind: "warn" | "info"; text: string } | null>(null);
  const chaosRef = useRef<ChaosConfig>({});
  const listRef = useRef<HTMLDivElement>(null);
  const lastVoiceUserText = useRef("");

  useEffect(() => {
    chaosRef.current = chaos;
  }, [chaos]);

  // ---- session bootstrap + restore shared history ----
  useEffect(() => {
    let id = "";
    try {
      id = localStorage.getItem("nova-session") || "";
      if (!id) {
        id = crypto.randomUUID();
        localStorage.setItem("nova-session", id);
      }
    } catch {
      id = crypto.randomUUID();
    }
    setSessionId(id);
    fetch(`/api/session?id=${id}`)
      .then((r) => r.json())
      .then((d: { messages?: StoredMessage[] }) => {
        if (d.messages?.length)
          setMessages(
            d.messages.map((m) => ({ id: uid(), role: m.role, channel: m.channel, text: m.content, steps: [], status: "done", flags: [] })),
          );
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  const patchMsg = useCallback((id: string, fn: (m: UiMessage) => UiMessage) => {
    setMessages((ms) => ms.map((m) => (m.id === id ? fn(m) : m)));
  }, []);

  const upsertTrace = useCallback((turnId: string, fn: (t: TurnTrace) => TurnTrace, init?: () => TurnTrace) => {
    setTraces((ts) => {
      const i = ts.findIndex((t) => t.turnId === turnId);
      if (i >= 0) {
        const copy = [...ts];
        copy[i] = fn(ts[i]);
        return copy;
      }
      return init ? [...ts, fn(init())] : ts;
    });
  }, []);

  const upsertStep = (steps: StepEvent[], s: StepEvent) => {
    const i = steps.findIndex((x) => x.id === s.id);
    if (i < 0) return [...steps, s];
    const c = [...steps];
    c[i] = s;
    return c;
  };

  // ---------------------------------------------------------------- chat ----
  const sendChat = async (text: string) => {
    if (!text.trim() || busy || !sessionId) return;
    setInput("");
    setBusy(true);
    setBanner(null);
    const aId = uid();
    setMessages((ms) => [
      ...ms,
      { id: uid(), role: "user", channel: "chat", text, steps: [], status: "done", flags: [] },
      { id: aId, role: "assistant", channel: "chat", text: "", steps: [], status: "streaming", flags: [] },
    ]);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, message: text, chaos: chaosRef.current }),
      });
      if (!res.ok || !res.body) throw new Error(`Server error ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const f of frames) {
          const line = f.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          const e = JSON.parse(line.slice(6)) as AgentEvent;
          handleChatEvent(aId, e);
        }
      }
    } catch (err) {
      patchMsg(aId, (m) => ({
        ...m,
        text: m.text || "I couldn't reach the server. Check your connection and try again — your conversation is saved.",
        flags: [...m.flags, "fallback"],
      }));
      setBanner({ kind: "warn", text: `Network error: ${(err as Error).message}` });
    } finally {
      patchMsg(aId, (m) => ({ ...m, status: "done" }));
      setBusy(false);
    }
  };

  const handleChatEvent = (aId: string, e: AgentEvent) => {
    switch (e.type) {
      case "step":
        patchMsg(aId, (m) => ({ ...m, steps: upsertStep(m.steps, e.step) }));
        break;
      case "token":
        patchMsg(aId, (m) => ({ ...m, text: m.text + e.text }));
        break;
      case "reset":
        patchMsg(aId, (m) => ({ ...m, text: "" }));
        break;
      case "guardrail":
        patchMsg(aId, (m) => ({ ...m, flags: [...new Set([...m.flags, e.verdict])] }));
        break;
      case "fallback":
        patchMsg(aId, (m) => ({ ...m, flags: [...new Set([...m.flags, "fallback"])] }));
        setBanner({ kind: "warn", text: `Degraded mode: ${e.reason}` });
        break;
      case "done":
        setTraces((ts) => [...ts, e.trace]);
        break;
      case "error":
        patchMsg(aId, (m) => ({ ...m, text: m.text || `Error: ${e.message}`, flags: [...m.flags, "fallback"] }));
        break;
    }
  };

  // --------------------------------------------------------------- voice ----
  const voiceMsgIds = useRef<Record<string, string>>({});
  // One assistant bubble per voice turn: tool-only responses and the spoken
  // answer that follows them share a message (like chat).
  const ridToMsg = useRef<Record<string, string>>({});
  const turnMsg = useRef<{ id: string; hasText: boolean } | null>(null);
  const msgFor = (rid: string) => ridToMsg.current[rid] ?? rid;
  const handlers = useRef<VoiceHandlers>(null as unknown as VoiceHandlers);
  handlers.current = {
    onUserSpeechStart: (key) => {
      voiceMsgIds.current[key] = key;
      turnMsg.current = null;
      setMessages((ms) => [...ms, { id: key, role: "user", channel: "voice", text: "", steps: [], status: "streaming", flags: [] }]);
    },
    onUserTranscriptDelta: (key, d) => patchMsg(key, (m) => ({ ...m, text: m.text + d })),
    onUserTranscript: (key, text) => {
      lastVoiceUserText.current = text;
      setMessages((ms) => {
        if (!ms.some((m) => m.id === key))
          return [...ms, { id: key, role: "user", channel: "voice", text, steps: [], status: "done", flags: [] }];
        if (!text) return ms.filter((m) => m.id !== key);
        return ms.map((m) => (m.id === key ? { ...m, text, status: "done" } : m));
      });
    },
    onAssistantStart: (rid) => {
      if (turnMsg.current && !turnMsg.current.hasText) {
        ridToMsg.current[rid] = turnMsg.current.id; // continue the same bubble
        patchMsg(turnMsg.current.id, (m) => ({ ...m, status: "streaming" }));
      } else {
        ridToMsg.current[rid] = rid;
        turnMsg.current = { id: rid, hasText: false };
        setMessages((ms) => [...ms, { id: rid, role: "assistant", channel: "voice", text: "", steps: [], status: "streaming", flags: [] }]);
      }
      upsertTrace(rid, (t) => t, () => newTrace(rid, "voice", lastVoiceUserText.current));
    },
    onAssistantDelta: (rid, d) => {
      const id = msgFor(rid);
      if (turnMsg.current?.id === id && d.trim()) turnMsg.current.hasText = true;
      patchMsg(id, (m) => ({ ...m, text: m.text + d }));
    },
    onAssistantDone: (rid, _text, cancelled) => {
      const id = msgFor(rid);
      setMessages((ms) =>
        ms
          .map((m) => (m.id === id ? { ...m, status: "done" as const, flags: cancelled ? [...new Set([...m.flags, "interrupted"])] : m.flags } : m))
          .filter((m) => !(m.id === id && !m.text && !m.steps.length && !cancelled)),
      );
    },
    onToolStart: (rid, callId, name, args) => {
      const step: StepEvent = { id: callId, label: LABELS[name] ?? name, kind: name === "search_policies" ? "rag" : "tool", status: "running", detail: args };
      const id = msgFor(rid);
      setMessages((ms) => {
        if (ms.some((m) => m.id === id)) return ms.map((m) => (m.id === id ? { ...m, steps: upsertStep(m.steps, step) } : m));
        return [...ms, { id, role: "assistant", channel: "voice", text: "", steps: [step], status: "streaming", flags: [] }];
      });
      upsertTrace(rid, (t) => ({ ...t, steps: upsertStep(t.steps, step) }), () => newTrace(rid, "voice", lastVoiceUserText.current));
    },
    onToolDone: (rid, callId, name, ok, output, durationMs, retrieval) => {
      const step: StepEvent = {
        id: callId,
        label: `${LABELS[name] ?? name}${ok ? "" : " — failed"}`,
        kind: name === "search_policies" ? "rag" : "tool",
        status: ok ? "done" : "error",
        durationMs,
        detail: JSON.stringify(output).slice(0, 600),
      };
      patchMsg(msgFor(rid), (m) => ({
        ...m,
        steps: upsertStep(m.steps, step),
        flags: name === "escalate_to_human" && ok ? [...new Set([...m.flags, "escalated"])] : m.flags,
      }));
      upsertTrace(rid, (t) => ({
        ...t,
        steps: upsertStep(t.steps, step),
        retrieval: retrieval ? [...t.retrieval, ...retrieval.chunks] : t.retrieval,
        outcome: name === "escalate_to_human" && ok ? "escalated" : t.outcome,
        totals: retrieval ? { ...t.totals, promptTokens: t.totals.promptTokens + retrieval.tokens, costUsd: t.totals.costUsd + retrieval.costUsd } : t.totals,
      }));
    },
    onInterrupted: () => {
      setBanner({ kind: "info", text: "Interrupted — Nova stopped speaking and is listening." });
      setTimeout(() => setBanner((b) => (b?.text.startsWith("Interrupted") ? null : b)), 2500);
    },
    onTrace: ({ responseId, latencyMs, call }) => {
      upsertTrace(
        responseId,
        (t) => ({
          ...t,
          totalMs: latencyMs ?? t.totalMs,
          ttftMs: latencyMs ?? t.ttftMs,
          llmCalls: [...t.llmCalls, call],
          totals: {
            promptTokens: t.totals.promptTokens + call.promptTokens,
            completionTokens: t.totals.completionTokens + call.completionTokens,
            costUsd: t.totals.costUsd + call.costUsd,
          },
        }),
        () => newTrace(responseId, "voice", lastVoiceUserText.current),
      );
    },
    onError: (msg, kind) => {
      setBanner({ kind: "warn", text: kind === "rate_limit" || kind === "timeout" || kind === "connection" ? `${msg} Switched back to chat.` : msg });
      setMode("chat");
    },
  };

  const voice = useRealtime(sessionId, chaosRef, handlers);

  const toggleMode = (m: Channel) => {
    if (m === mode) return;
    setMode(m);
    setBanner(null);
    if (m === "voice") voice.start();
    else voice.stop();
  };

  const sessionCost = useMemo(() => traces.reduce((a, t) => a + t.totals.costUsd, 0), [traces]);

  const resetAll = async () => {
    voice.stop();
    setMode("chat");
    if (sessionId) await fetch(`/api/session?id=${sessionId}`, { method: "DELETE" }).catch(() => {});
    const id = crypto.randomUUID();
    try {
      localStorage.setItem("nova-session", id);
    } catch {}
    setSessionId(id);
    setMessages([]);
    setTraces([]);
    setBanner(null);
  };

  const chaosActive = !!(chaos.failTool || chaos.slowTools || chaos.llmTimeout || chaos.rateLimit);

  return (
    <div className={`app ${drawer ? "with-drawer" : ""}`}>
      <main className="main">
        <header className="top">
          <div className="brand">
            <div className="logo">N</div>
            <div>
              <h1>Nova</h1>
              <p className="muted">Nimbus customer support</p>
            </div>
          </div>

          <div className="mode-toggle" role="tablist">
            <button role="tab" aria-selected={mode === "chat"} className={mode === "chat" ? "on" : ""} onClick={() => toggleMode("chat")}>
              💬 Chat
            </button>
            <button role="tab" aria-selected={mode === "voice"} className={mode === "voice" ? "on" : ""} onClick={() => toggleMode("voice")}>
              🎙 Voice
            </button>
          </div>

          <div className="top-actions">
            <div className="chaos-wrap">
              <button className={`ghost ${chaosActive ? "chaos-on" : ""}`} onClick={() => setChaosOpen(!chaosOpen)}>
                ⚡ Failure injection{chaosActive ? " · on" : ""}
              </button>
              {chaosOpen && (
                <div className="chaos">
                  <p className="muted small">Simulate upstream failures to see graceful degradation.</p>
                  <label>
                    Fail tool
                    <select value={chaos.failTool ?? ""} onChange={(e) => setChaos({ ...chaos, failTool: e.target.value || null })}>
                      <option value="">none</option>
                      {TOOL_NAMES.map((t) => (
                        <option key={t}>{t}</option>
                      ))}
                    </select>
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={!!chaos.slowTools} onChange={(e) => setChaos({ ...chaos, slowTools: e.target.checked })} />
                    Slow tools (+1.5s)
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={!!chaos.llmTimeout} onChange={(e) => setChaos({ ...chaos, llmTimeout: e.target.checked })} />
                    Primary LLM times out → fallback model
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={!!chaos.rateLimit} onChange={(e) => setChaos({ ...chaos, rateLimit: e.target.checked })} />
                    All LLM calls rate-limited (429)
                  </label>
                </div>
              )}
            </div>
            <button className="ghost" onClick={resetAll} title="Start a new session">
              ↺ New session
            </button>
            <button className="primary-outline" onClick={() => setDrawer(!drawer)}>
              ◧ Traces <span className="pill">${sessionCost.toFixed(4)}</span>
            </button>
          </div>
        </header>

        {banner && <div className={`banner banner-${banner.kind}`}>{banner.text}</div>}

        <div className="messages" ref={listRef}>
          {messages.length === 0 && (
            <div className="empty">
              <h2>Hi, I'm Nova 👋</h2>
              <p className="muted">
                I can answer questions about Nimbus plans and policies, and handle refunds, cancellations and more once I've verified you. Try one of
                these — or switch to voice.
              </p>
              <div className="suggest">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => sendChat(s)}>
                    {s}
                  </button>
                ))}
              </div>
              <details className="accounts">
                <summary>Demo accounts</summary>
                <table>
                  <tbody>
                    {DEMO_ACCOUNTS.map(([e, p, d]) => (
                      <tr key={e}>
                        <td>{e}</td>
                        <td>PIN {p}</td>
                        <td className="muted">{d}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            </div>
          )}

          {messages.map((m) => (
            <div key={m.id} className={`msg msg-${m.role}`}>
              {m.role === "assistant" && <div className="avatar">N</div>}
              <div className="bubble-wrap">
                {m.steps.length > 0 && (
                  <ul className="steps">
                    {m.steps.map((s) => (
                      <li key={s.id} className={`step step-${s.status} step-${s.kind}`} title={s.detail}>
                        <span className="step-icon">{s.status === "running" ? <span className="spinner" /> : s.status === "done" ? "✓" : s.status === "retry" ? "↻" : "!"}</span>
                        <span>{s.label}</span>
                        {s.durationMs !== undefined && <span className="step-ms">{s.durationMs}ms</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {(m.text || m.status === "streaming") && (
                  <div className="bubble">
                    {m.channel === "voice" && <span className="via">🎙</span>}
                    {m.text ? renderInline(m.text) : <span className="typing"><i /><i /><i /></span>}
                    {m.status === "streaming" && m.text && <span className="caret" />}
                  </div>
                )}
                {m.flags.length > 0 && (
                  <div className="flags">
                    {m.flags.map((f) => (
                      <span key={f} className={`flag flag-${f}`}>
                        {f === "escalated" ? "↗ escalated to human" : f === "ungrounded" ? "⚠ grounding check failed" : f === "blocked" ? "⛔ blocked by guardrail" : f === "interrupted" ? "✋ interrupted" : "⚡ fallback"}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>

        {mode === "voice" ? (
          <div className="voice">
            <div className="voice-status">
              <span className={`dot dot-${voice.status}`} />
              {voice.status === "connecting"
                ? "Connecting…"
                : voice.status === "live"
                  ? voice.userSpeaking
                    ? "Listening…"
                    : voice.assistantSpeaking
                      ? "Nova is speaking — just talk to interrupt"
                      : "Live — go ahead and speak"
                  : voice.status === "error"
                    ? "Voice unavailable"
                    : "Voice idle"}
            </div>
            <div className="waves">
              <Waveform stream={voice.micStream} color="#4f8cff" label="You" active={voice.userSpeaking} />
              <Waveform stream={voice.agentStream} color="#13b68a" label="Nova" active={voice.assistantSpeaking} />
            </div>
            <div className="voice-actions">
              <button className="ghost" disabled={!voice.assistantSpeaking} onClick={voice.interrupt}>
                ✋ Interrupt
              </button>
              {voice.status === "live" || voice.status === "connecting" ? (
                <button className="danger" onClick={() => toggleMode("chat")}>
                  End voice
                </button>
              ) : (
                <button className="primary" onClick={voice.start}>
                  Reconnect
                </button>
              )}
            </div>
          </div>
        ) : (
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              sendChat(input);
            }}
          >
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask about billing, refunds, plans…" disabled={busy} maxLength={2000} />
            <button className="primary" disabled={busy || !input.trim()}>
              {busy ? "…" : "Send"}
            </button>
          </form>
        )}
      </main>

      <ObservabilityDrawer open={drawer} onClose={() => setDrawer(false)} traces={traces} />
    </div>
  );
}
