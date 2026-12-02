"use client";

import { useCallback, useRef, useState } from "react";
import type { ChaosConfig, LlmCallTrace, RetrievedChunk } from "@/lib/types";

export type VoiceStatus = "idle" | "connecting" | "live" | "error";

export interface VoiceHandlers {
  onUserSpeechStart: (key: string) => void;
  onUserTranscriptDelta: (key: string, delta: string) => void;
  onUserTranscript: (key: string, text: string) => void;
  onAssistantStart: (responseId: string) => void;
  onAssistantDelta: (responseId: string, delta: string) => void;
  onAssistantDone: (responseId: string, text: string, cancelled: boolean) => void;
  onToolStart: (responseId: string, callId: string, name: string, args: string) => void;
  onToolDone: (responseId: string, callId: string, name: string, ok: boolean, output: unknown, durationMs: number, retrieval?: { chunks: RetrievedChunk[]; confident: boolean; costUsd: number; tokens: number }) => void;
  onInterrupted: () => void;
  onTrace: (t: { responseId: string; latencyMs?: number; call: LlmCallTrace }) => void;
  onError: (msg: string, kind?: string) => void;
}

// Rough blended estimate for realtime audio tokens (USD / 1M) — cost meter only.
const RT_PRICE = { audioIn: 32, audioOut: 64, textIn: 4, textOut: 16 };

/**
 * WebRTC connection to the OpenAI Realtime API.
 * - Server VAD + interrupt_response gives barge-in: when the user starts
 *   talking, the server cancels the in-flight response and truncates audio.
 * - Tool calls are forwarded to /api/tools so voice shares chat's tools/state.
 */
export function useRealtime(sessionId: string, chaosRef: React.MutableRefObject<ChaosConfig>, handlers: React.MutableRefObject<VoiceHandlers>) {
  const [status, setStatus] = useState<VoiceStatus>("idle");
  const [micStream, setMicStream] = useState<MediaStream | null>(null);
  const [agentStream, setAgentStream] = useState<MediaStream | null>(null);
  const [assistantSpeaking, setAssistantSpeaking] = useState(false);
  const [userSpeaking, setUserSpeaking] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const speakingRef = useRef(false);
  const responseActive = useRef(false);
  const speechStoppedAt = useRef<number | null>(null);
  const firstAudioAt = useRef<Record<string, number>>({});
  const pendingUserKey = useRef<string | null>(null);
  const itemToKey = useRef<Record<string, string>>({});
  const transcripts = useRef<Record<string, string>>({});
  const handledCalls = useRef<Set<string>>(new Set());

  const send = (obj: unknown) => {
    const dc = dcRef.current;
    if (dc && dc.readyState === "open") dc.send(JSON.stringify(obj));
  };

  const persist = (role: "user" | "assistant", content: string) => {
    if (!content.trim()) return;
    fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, messages: [{ role, channel: "voice", content }] }),
    }).catch(() => {});
  };

  const runToolCalls = async (responseId: string, calls: { call_id: string; name: string; arguments: string }[]) => {
    const h = handlers.current;
    const results = await Promise.all(
      calls.map(async (c) => {
        try {
          const r = await fetch("/api/tools", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId, name: c.name, args: c.arguments, chaos: chaosRef.current }),
          });
          const data = await r.json();
          h.onToolDone(responseId, c.call_id, c.name, !!data.ok, data.output, data.durationMs ?? 0, data.retrieval);
          return { call_id: c.call_id, output: JSON.stringify(data.output ?? { error: "no output" }) };
        } catch (e) {
          const output = { error: `Tool request failed: ${(e as Error).message}`, instruction: "Apologise and offer to escalate." };
          h.onToolDone(responseId, c.call_id, c.name, false, output, 0);
          return { call_id: c.call_id, output: JSON.stringify(output) };
        }
      }),
    );
    for (const r of results) send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: r.call_id, output: r.output } });
    send({ type: "response.create" });
  };

  const onMessage = (ev: MessageEvent) => {
    const e = JSON.parse(ev.data);
    const h = handlers.current;
    switch (e.type) {
      case "input_audio_buffer.speech_started": {
        setUserSpeaking(true);
        if (speakingRef.current || responseActive.current) h.onInterrupted();
        const key = `vu_${Date.now()}`;
        pendingUserKey.current = key;
        h.onUserSpeechStart(key);
        break;
      }
      case "input_audio_buffer.speech_stopped":
        setUserSpeaking(false);
        speechStoppedAt.current = Date.now();
        break;
      case "input_audio_buffer.committed":
        if (pendingUserKey.current && e.item_id) itemToKey.current[e.item_id] = pendingUserKey.current;
        break;
      case "conversation.item.input_audio_transcription.delta": {
        const key = itemToKey.current[e.item_id];
        if (key) h.onUserTranscriptDelta(key, e.delta ?? "");
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const key = itemToKey.current[e.item_id] ?? `vu_${e.item_id}`;
        const text = (e.transcript ?? "").trim();
        h.onUserTranscript(key, text);
        persist("user", text);
        break;
      }
      case "response.created":
        responseActive.current = true;
        transcripts.current[e.response.id] = "";
        h.onAssistantStart(e.response.id);
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const id = e.response_id;
        firstAudioAt.current[id] ??= Date.now();
        transcripts.current[id] = (transcripts.current[id] ?? "") + (e.delta ?? "");
        h.onAssistantDelta(id, e.delta ?? "");
        break;
      }
      case "output_audio_buffer.started":
        speakingRef.current = true;
        setAssistantSpeaking(true);
        break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        speakingRef.current = false;
        setAssistantSpeaking(false);
        break;
      case "response.function_call_arguments.done":
        h.onToolStart(e.response_id, e.call_id, e.name, e.arguments);
        break;
      case "response.done": {
        responseActive.current = false;
        const resp = e.response ?? {};
        const id: string = resp.id;
        const cancelled = resp.status === "cancelled";
        const text = transcripts.current[id] ?? "";
        h.onAssistantDone(id, text, cancelled);
        persist("assistant", text + (cancelled ? " [interrupted]" : ""));

        const u = resp.usage ?? {};
        const inD = u.input_token_details ?? {};
        const outD = u.output_token_details ?? {};
        const cost =
          ((inD.audio_tokens ?? 0) * RT_PRICE.audioIn +
            (inD.text_tokens ?? 0) * RT_PRICE.textIn +
            (outD.audio_tokens ?? 0) * RT_PRICE.audioOut +
            (outD.text_tokens ?? 0) * RT_PRICE.textOut) /
          1_000_000;
        const latency =
          speechStoppedAt.current && firstAudioAt.current[id] ? firstAudioAt.current[id] - speechStoppedAt.current : undefined;
        h.onTrace({
          responseId: id,
          latencyMs: latency && latency > 0 ? latency : undefined,
          call: {
            model: "realtime",
            purpose: "realtime",
            attempt: 1,
            promptTokens: u.input_tokens ?? 0,
            completionTokens: u.output_tokens ?? 0,
            latencyMs: latency && latency > 0 ? latency : 0,
            costUsd: cost,
            error: resp.status === "failed" ? JSON.stringify(resp.status_details ?? {}) : undefined,
          },
        });

        const calls = (resp.output ?? []).filter(
          (o: { type: string; call_id: string }) => o.type === "function_call" && !handledCalls.current.has(o.call_id),
        );
        if (calls.length && !cancelled) {
          calls.forEach((c: { call_id: string }) => handledCalls.current.add(c.call_id));
          runToolCalls(id, calls);
        }
        break;
      }
      case "error":
        h.onError(e.error?.message ?? "Realtime error");
        break;
    }
  };

  const stop = useCallback(() => {
    dcRef.current?.close();
    pcRef.current?.getSenders().forEach((s) => s.track?.stop());
    pcRef.current?.close();
    if (audioRef.current) audioRef.current.srcObject = null;
    pcRef.current = null;
    dcRef.current = null;
    setMicStream(null);
    setAgentStream(null);
    setAssistantSpeaking(false);
    setUserSpeaking(false);
    speakingRef.current = false;
    setStatus("idle");
  }, []);

  const start = useCallback(async () => {
    const h = handlers.current;
    setStatus("connecting");
    try {
      const r = await fetch("/api/realtime/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, chaos: chaosRef.current }),
      });
      const sess = await r.json();
      if (!r.ok) throw Object.assign(new Error(sess.error || "Could not start voice"), { kind: sess.kind });

      const pc = new RTCPeerConnection();
      pcRef.current = pc;
      const audio = audioRef.current ?? new Audio();
      audio.autoplay = true;
      audioRef.current = audio;
      pc.ontrack = (ev) => {
        audio.srcObject = ev.streams[0];
        setAgentStream(ev.streams[0]);
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
          h.onError("Voice connection dropped — your conversation is saved; continue in chat or reconnect.", "connection");
          stop();
        }
      };

      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      setMicStream(mic);
      pc.addTrack(mic.getTracks()[0], mic);

      const dc = pc.createDataChannel("oai-events");
      dcRef.current = dc;
      dc.onmessage = onMessage;

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const sdp = await fetch("https://api.openai.com/v1/realtime/calls", {
        method: "POST",
        body: offer.sdp,
        headers: { Authorization: `Bearer ${sess.clientSecret}`, "Content-Type": "application/sdp" },
      });
      if (!sdp.ok) throw new Error(`Realtime connect failed (${sdp.status})`);
      await pc.setRemoteDescription({ type: "answer", sdp: await sdp.text() });
      setStatus("live");
    } catch (e) {
      stop();
      setStatus("error");
      h.onError((e as Error).message, (e as { kind?: string }).kind);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, stop]);

  /** Manual barge-in (button) — same effect as speaking over the agent. */
  const interrupt = useCallback(() => {
    send({ type: "response.cancel" });
    send({ type: "output_audio_buffer.clear" });
    handlers.current.onInterrupted();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { status, start, stop, interrupt, micStream, agentStream, assistantSpeaking, userSpeaking };
}
