"use client";

import { useEffect, useRef } from "react";

/** Live frequency-bar waveform for a MediaStream (mic or agent audio). */
export function Waveform({ stream, color, label, active }: { stream: MediaStream | null; color: string; label: string; active: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const g = cv.getContext("2d")!;
    let raf = 0;
    let ctx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    const bars = 40;

    if (stream && stream.getAudioTracks().length) {
      ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.75;
      src.connect(analyser); // analysis only — not routed to speakers
    }
    const data = new Uint8Array(analyser?.frequencyBinCount ?? 128);

    const draw = () => {
      const { width, height } = cv;
      g.clearRect(0, 0, width, height);
      analyser?.getByteFrequencyData(data);
      const w = width / bars;
      for (let i = 0; i < bars; i++) {
        const v = analyser ? data[Math.floor((i / bars) * data.length * 0.7)] / 255 : 0;
        const h = Math.max(3, v * height * 0.95);
        g.fillStyle = color;
        g.globalAlpha = analyser ? 0.35 + v * 0.65 : 0.2;
        const x = i * w + w * 0.2;
        g.beginPath();
        g.roundRect(x, (height - h) / 2, w * 0.6, h, 3);
        g.fill();
      }
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => {
      cancelAnimationFrame(raf);
      ctx?.close();
    };
  }, [stream, color]);

  return (
    <div className={`wave ${active ? "wave-active" : ""}`}>
      <span className="wave-label">{label}</span>
      <canvas ref={canvas} width={320} height={56} />
    </div>
  );
}
