"use client";

import { useState } from "react";
import type { TurnTrace } from "@/lib/types";

const usd = (n: number) => (n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(4)}`);
const ms = (n?: number) => (n === undefined ? "—" : n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`);

export function ObservabilityDrawer({ open, onClose, traces }: { open: boolean; onClose: () => void; traces: TurnTrace[] }) {
  const totals = traces.reduce(
    (a, t) => ({
      cost: a.cost + t.totals.costUsd,
      tokens: a.tokens + t.totals.promptTokens + t.totals.completionTokens,
      turns: a.turns + 1,
      lat: a.lat + t.totalMs,
    }),
    { cost: 0, tokens: 0, turns: 0, lat: 0 },
  );

  return (
    <aside className={`drawer ${open ? "drawer-open" : ""}`} aria-hidden={!open}>
      <header className="drawer-head">
        <div>
          <h2>Observability</h2>
          <p className="muted">Per-turn traces, latency, tokens and estimated cost</p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
      </header>

      <div className="stat-row">
        <Stat label="Turns" value={String(totals.turns)} />
        <Stat label="Tokens" value={totals.tokens.toLocaleString()} />
        <Stat label="Est. cost" value={usd(totals.cost)} />
        <Stat label="Avg latency" value={ms(totals.turns ? totals.lat / totals.turns : undefined)} />
      </div>

      <div className="trace-list">
        {traces.length === 0 && <p className="muted pad">Send a message or talk to Nova to see traces.</p>}
        {[...traces].reverse().map((t) => (
          <TraceCard key={t.turnId} t={t} />
        ))}
      </div>
    </aside>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span className="stat-v">{value}</span>
      <span className="stat-l">{label}</span>
    </div>
  );
}

function TraceCard({ t }: { t: TurnTrace }) {
  const [open, setOpen] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const lastPrompt = [...t.llmCalls].reverse().find((c) => c.prompt)?.prompt;

  return (
    <div className="trace">
      <button className="trace-head" onClick={() => setOpen(!open)}>
        <span className={`chip chip-${t.channel}`}>{t.channel === "voice" ? "🎙 voice" : "💬 chat"}</span>
        <span className={`chip chip-out-${t.outcome}`}>{t.outcome}</span>
        <span className="trace-q">{t.userText || "(voice turn)"}</span>
        <span className="trace-meta">
          {ms(t.totalMs)} · {(t.totals.promptTokens + t.totals.completionTokens).toLocaleString()} tok · {usd(t.totals.costUsd)}
        </span>
      </button>

      {open && (
        <div className="trace-body">
          <div className="kv">
            <span>Time to first token</span>
            <b>{ms(t.ttftMs)}</b>
            <span>Total latency</span>
            <b>{ms(t.totalMs)}</b>
            <span>Prompt / completion</span>
            <b>
              {t.totals.promptTokens} / {t.totals.completionTokens}
            </b>
          </div>

          <h4>Steps</h4>
          <ol className="timeline">
            {t.steps.map((s) => (
              <li key={s.id} className={`tl tl-${s.status}`}>
                <span className="tl-label">{s.label}</span>
                <span className="tl-ms">{ms(s.durationMs)}</span>
                {s.detail && <code className="tl-detail">{s.detail}</code>}
              </li>
            ))}
          </ol>

          <h4>Model calls</h4>
          <table className="calls">
            <thead>
              <tr>
                <th>model</th>
                <th>purpose</th>
                <th>#</th>
                <th>in/out</th>
                <th>latency</th>
                <th>cost</th>
              </tr>
            </thead>
            <tbody>
              {t.llmCalls.map((c, i) => (
                <tr key={i} className={c.error ? "row-err" : ""} title={c.error}>
                  <td>{c.model}</td>
                  <td>{c.purpose}</td>
                  <td>{c.attempt}</td>
                  <td>{c.error ? "error" : `${c.promptTokens}/${c.completionTokens}`}</td>
                  <td>{ms(c.latencyMs)}</td>
                  <td>{usd(c.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {t.retrieval.length > 0 && (
            <>
              <h4>Retrieved chunks</h4>
              <ul className="chunks">
                {t.retrieval.map((c, i) => (
                  <li key={`${c.id}-${i}`}>
                    <span className="score" data-low={c.score < 0.3}>{c.score.toFixed(3)}</span>
                    <span className="chunk-sec">{c.section}</span>
                    <span className="chip">{c.tier}</span>
                  </li>
                ))}
              </ul>
            </>
          )}

          {lastPrompt !== undefined && (
            <>
              <button className="link" onClick={() => setShowPrompt(!showPrompt)}>
                {showPrompt ? "Hide" : "Show"} final prompt trace
              </button>
              {showPrompt && <pre className="prompt">{JSON.stringify(lastPrompt, null, 2)}</pre>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
