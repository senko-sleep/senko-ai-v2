"use client";

/**
 * The room the interface lives in: near-black, with coral, blue and violet light radiating from
 * a few soft sources. The lights drift, lean toward the cursor and the composer, and swell with
 * the AI's activity. Inside the light, faint glyphs drift like dust in a projector beam.
 */

import { useEffect, useRef } from "react";
import { companion } from "@/lib/companion/bus";

const GLYPHS = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン0123456789+*=#@&%<>{}";

export default function AuroraBackdrop() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const g = cv.getContext("2d", { alpha: true });
    if (!g) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const scale = 0.5; // half resolution: it's all soft light anyway
    let W = 0, H = 0;
    const resize = () => {
      W = Math.ceil(innerWidth * scale); H = Math.ceil(innerHeight * scale);
      cv.width = W; cv.height = H;
    };
    resize();
    window.addEventListener("resize", resize);

    const cell = 9;
    // A sparse field of glyphs that slowly drift upward and flicker.
    const dust = Array.from({ length: 220 }, () => ({
      x: Math.random(), y: Math.random(), ch: GLYPHS[Math.floor(Math.random() * GLYPHS.length)],
      sp: 0.004 + Math.random() * 0.012, ph: Math.random() * 6.28, swap: performance.now() + Math.random() * 4000,
    }));
    const pointer = { x: 0.5, y: 0.7, tx: 0.5, ty: 0.7 };
    const onMove = (e: PointerEvent) => { pointer.tx = e.clientX / innerWidth; pointer.ty = e.clientY / innerHeight; };
    window.addEventListener("pointermove", onMove, { passive: true });

    const read = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    let colors = ["#ff7a45", "#4d7dff", "#9a6bff"];
    let energy = 0.5;
    const unsub = companion.subscribe(() => {
      colors = [read("--sk-aura-a") || colors[0], read("--sk-aura-b") || colors[1], read("--sk-aura-c") || colors[2]];
      energy = Number(read("--sk-aura-energy")) || 0.5;
    });
    let shown = energy;
    const rgba = (hex: string, a: number) => {
      const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
      return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a.toFixed(3)})`;
    };

    let frame = 0, last = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (now - last < (reduce ? 1000 : 33)) return; // ~30 fps is plenty for drifting light
      last = now;
      const t = now / 1000;
      shown += (energy - shown) * 0.05;
      pointer.x += (pointer.tx - pointer.x) * 0.03;
      pointer.y += (pointer.ty - pointer.y) * 0.03;
      const perch = document.querySelector<HTMLElement>("[data-companion-perch]")?.getBoundingClientRect();
      const cx = perch && perch.width ? (perch.left + perch.width / 2) / innerWidth : 0.5;
      const cy = perch && perch.width ? (perch.top + perch.height / 2) / innerHeight : 0.72;

      g.clearRect(0, 0, W, H);
      // Three light sources: two flank the composer (like light leaking from its edges), one roams.
      const lights = [
        { x: cx - 0.2 + Math.sin(t * 0.21) * 0.05 + (pointer.x - 0.5) * 0.06, y: cy + Math.cos(t * 0.17) * 0.04, r: 0.34, c: colors[0], a: 0.2 },
        { x: cx + 0.2 + Math.cos(t * 0.19) * 0.05 + (pointer.x - 0.5) * 0.06, y: cy + 0.04 + Math.sin(t * 0.23) * 0.04, r: 0.36, c: colors[1], a: 0.2 },
        { x: 0.5 + Math.sin(t * 0.07) * 0.35, y: 0.12 + Math.cos(t * 0.09) * 0.08, r: 0.45, c: colors[2], a: 0.1 },
      ];
      g.globalCompositeOperation = "lighter";
      for (const L of lights) {
        const x = L.x * W, y = L.y * H, r = L.r * Math.max(W, H) * (0.8 + shown * 0.4);
        const grad = g.createRadialGradient(x, y, 0, x, y, r);
        grad.addColorStop(0, rgba(L.c, L.a * (0.55 + shown * 0.7)));
        grad.addColorStop(0.45, rgba(L.c, L.a * 0.35 * (0.5 + shown)));
        grad.addColorStop(1, rgba(L.c, 0));
        g.fillStyle = grad;
        g.fillRect(0, 0, W, H);
      }
      // Glyph dust: only visible where the light falls.
      g.globalCompositeOperation = "source-over";
      g.font = `${cell}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      g.textAlign = "center";
      for (const d of dust) {
        if (!reduce) d.y -= d.sp * 0.016 * (0.6 + shown);
        if (d.y < -0.02) { d.y = 1.02; d.x = Math.random(); }
        if (now > d.swap) { d.ch = GLYPHS[Math.floor(Math.random() * GLYPHS.length)]; d.swap = now + 1500 + Math.random() * 5000; }
        let lit = 0, col = colors[0];
        for (const L of lights.slice(0, 2)) {
          const dist = Math.hypot((d.x - L.x) * 1.6, d.y - L.y);
          const v = Math.max(0, 1 - dist / (L.r * 0.9));
          if (v > lit) { lit = v; col = L.c; }
        }
        if (lit < 0.05) continue;
        const flicker = 0.6 + 0.4 * Math.sin(t * 2 + d.ph);
        g.fillStyle = rgba(col, lit * flicker * (0.22 + shown * 0.25));
        g.fillText(d.ch, d.x * W, d.y * H);
      }
    };
    const onVisible = () => { cancelAnimationFrame(frame); if (!document.hidden) frame = requestAnimationFrame(draw); };
    document.addEventListener("visibilitychange", onVisible);
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      unsub();
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return <canvas ref={ref} className="sk-aurora" aria-hidden="true" />;
}
