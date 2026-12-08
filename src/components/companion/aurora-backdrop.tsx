"use client";

/**
 * The room the interface lives in: near-black, with coral, blue and violet light radiating from
 * a few soft sources. The lights drift, lean toward the cursor and the composer, and swell with
 * the AI's activity. Two things only show where the light falls:
 *  - a fine grid, like a floor seen through haze, that slides with the conversation's scroll
 *    and brightens briefly while you scroll;
 *  - faint glyphs drifting like dust in a projector beam.
 * Pictures on screen spill their own colour into the room (like a screen lighting a dark wall),
 * so images blend into the page instead of sitting on top of it.
 */

import { useEffect, useRef } from "react";
import { companion } from "@/lib/companion/bus";

const GLYPHS = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン0123456789+*=#@&%<>{}";
/** The dust takes on the companion's feeling: hearts when it's smitten, rain when it's sad… */
const MOOD_DUST: Partial<Record<string, { set: string; speed: number; fall?: boolean; jitter?: number }>> = {
  love: { set: "♥♡♥✿♡", speed: 1.1 },
  blush: { set: "♡✿❀♡・", speed: 0.9 },
  excited: { set: "★✦✧+*☆", speed: 2.2 },
  happy: { set: "✦♪+アイウエオ☆", speed: 1.3 },
  mad: { set: "!#%&*×!!", speed: 2.4, jitter: 1 },
  sad: { set: "|ˈ'︙.|", speed: 1.4, fall: true },
  sleepy: { set: "zZz…", speed: 0.4 },
  thinking: { set: "01{}<>=+?アカサ", speed: 1.2 },
};
const KIND_MARK: Record<string, string> = { search: "", browse: "", code: "</> ", image: "", thinking: "" };

type Rgb = [number, number, number];
type Light = { x: number; y: number; r: number; c: Rgb; a: number };

const hex = (h: string): Rgb => {
  const n = parseInt(h.replace("#", "").slice(0, 6), 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [255, 122, 69];
};
const rgba = (c: Rgb, a: number) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${Math.max(0, a).toFixed(3)})`;

/** The colour a picture throws onto the wall: its average, pulled toward its most vivid tone. */
function sampleImage(img: HTMLImageElement, probe: CanvasRenderingContext2D): Rgb | null {
  try {
    probe.clearRect(0, 0, 8, 8);
    probe.drawImage(img, 0, 0, 8, 8);
    const d = probe.getImageData(0, 0, 8, 8).data; // throws for cross-origin pictures: they just don't glow
    let r = 0, g = 0, b = 0, n = 0, best: Rgb = [0, 0, 0], bestS = -1;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;
      r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
      const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      const s = (mx - mn) * (mx / 255);
      if (s > bestS) { bestS = s; best = [d[i], d[i + 1], d[i + 2]]; }
    }
    if (!n) return null;
    const avg: Rgb = [r / n, g / n, b / n];
    const mix: Rgb = [avg[0] * 0.45 + best[0] * 0.55, avg[1] * 0.45 + best[1] * 0.55, avg[2] * 0.45 + best[2] * 0.55];
    // Light, not paint: lift dark pictures so their glow still reads on near-black.
    const peak = Math.max(mix[0], mix[1], mix[2], 1);
    const lift = Math.min(2.2, 210 / peak);
    return [Math.min(255, mix[0] * lift), Math.min(255, mix[1] * lift), Math.min(255, mix[2] * lift)];
  } catch {
    return null;
  }
}

export default function AuroraBackdrop() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const g = cv.getContext("2d", { alpha: true });
    // Offscreen layers: the light on its own, and the grid tinted by it.
    const lightCv = document.createElement("canvas");
    const gridCv = document.createElement("canvas");
    const lg = lightCv.getContext("2d");
    const gg = gridCv.getContext("2d");
    const probeCv = document.createElement("canvas");
    probeCv.width = probeCv.height = 8;
    const probe = probeCv.getContext("2d", { willReadFrequently: true });
    if (!g || !lg || !gg || !probe) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const scale = 0.5; // half resolution: it's all soft light anyway
    let W = 0, H = 0;
    const resize = () => {
      W = Math.ceil(innerWidth * scale); H = Math.ceil(innerHeight * scale);
      for (const c of [cv, lightCv, gridCv]) { c.width = W; c.height = H; }
    };
    resize();
    window.addEventListener("resize", resize);

    const cell = 9;
    const dust = Array.from({ length: 200 }, () => ({
      x: Math.random(), y: Math.random(), ch: GLYPHS[Math.floor(Math.random() * GLYPHS.length)],
      sp: 0.004 + Math.random() * 0.012, ph: Math.random() * 6.28, swap: performance.now() + Math.random() * 4000,
    }));
    // Words the AI is working with, assembling out of the dust as a small linked graph.
    type Word = { text: string; x: number; y: number; born: number; life: number; c: number };
    const words: Word[] = [];
    let nextWord = 0, wordIdx = 0, lastTopic = "";
    const pointer = { x: 0.5, y: 0.7, tx: 0.5, ty: 0.7 };
    const onMove = (e: PointerEvent) => { pointer.tx = e.clientX / innerWidth; pointer.ty = e.clientY / innerHeight; };
    window.addEventListener("pointermove", onMove, { passive: true });

    // Scrolling: the grid travels with whatever is being scrolled, and glows a little while it moves.
    const scroll = { el: null as Element | null, last: 0, offset: 0, shown: 0, boost: 0 };
    const onScroll = (e: Event) => {
      const el = e.target instanceof Element ? e.target : document.scrollingElement;
      if (!el || el.closest?.(".sk-companion")) return;
      const top = el.scrollTop;
      if (scroll.el !== el) { scroll.el = el; scroll.last = top; return; }
      const dy = top - scroll.last;
      scroll.last = top;
      scroll.offset += dy;
      scroll.boost = Math.min(1, scroll.boost + Math.abs(dy) / 260);
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });

    const read = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    let colors: Rgb[] = [hex("#ff7a45"), hex("#4d7dff"), hex("#9a6bff")];
    let energy = 0.5;
    const unsub = companion.subscribe(() => {
      colors = [hex(read("--sk-aura-a") || "#ff7a45"), hex(read("--sk-aura-b") || "#4d7dff"), hex(read("--sk-aura-c") || "#9a6bff")];
      energy = Number(read("--sk-aura-energy")) || 0.5;
    });
    let shown = energy;

    // Pictures on screen, each with the light it throws. Faded in and out so nothing pops.
    const tints = new Map<string, Rgb | null>();
    type Glow = { x: number; y: number; r: number; c: Rgb; a: number; target: number; seen: number };
    const glows = new Map<HTMLImageElement, Glow>();
    let lastScan = 0;
    const scanImages = (now: number) => {
      lastScan = now;
      for (const gl of glows.values()) gl.target = 0;
      const imgs = document.querySelectorAll<HTMLImageElement>(".sk img");
      let count = 0;
      for (const img of imgs) {
        if (count >= 8) break;
        if (!img.complete || !img.naturalWidth || img.closest("[data-companion-sidebar], .sk-companion")) continue;
        const r = img.getBoundingClientRect();
        if (r.width < 56 || r.height < 56 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
        const key = img.currentSrc || img.src;
        if (!tints.has(key)) tints.set(key, sampleImage(img, probe));
        const c = tints.get(key);
        if (!c) continue;
        count++;
        const gl = glows.get(img) ?? { x: 0, y: 0, r: 0, c, a: 0, target: 0, seen: now };
        gl.x = (r.left + r.width / 2) / innerWidth;
        gl.y = (r.top + r.height / 2) / innerHeight;
        gl.r = Math.max(r.width, r.height) / Math.max(innerWidth, innerHeight);
        gl.c = c;
        gl.target = 1;
        glows.set(img, gl);
      }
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
      scroll.shown += (scroll.offset - scroll.shown) * 0.25;
      scroll.boost *= 0.94;
      // Picture glows follow their pictures every frame (cheap), and the list is re-read a few times a second.
      if (now - lastScan > 350) scanImages(now);
      for (const [img, gl] of glows) {
        if (gl.target && img.isConnected) {
          const r = img.getBoundingClientRect();
          gl.x = (r.left + r.width / 2) / innerWidth;
          gl.y = (r.top + r.height / 2) / innerHeight;
        }
        gl.a += (gl.target - gl.a) * 0.08;
        if (!gl.target && gl.a < 0.01) glows.delete(img);
      }

      const perch = document.querySelector<HTMLElement>("[data-companion-perch]")?.getBoundingClientRect();
      const cx = perch && perch.width ? (perch.left + perch.width / 2) / innerWidth : 0.5;
      const cy = perch && perch.width ? (perch.top + perch.height / 2) / innerHeight : 0.72;
      // Pictures borrow some of the room's light while they're on screen, so it doesn't get brighter overall.
      let picWeight = 0;
      for (const gl of glows.values()) picWeight += gl.a;
      const roomDim = 1 - Math.min(0.35, picWeight * 0.12);

      const lights: Light[] = [
        { x: cx - 0.2 + Math.sin(t * 0.21) * 0.05 + (pointer.x - 0.5) * 0.06, y: cy + Math.cos(t * 0.17) * 0.04, r: 0.34, c: colors[0], a: 0.2 * roomDim },
        { x: cx + 0.2 + Math.cos(t * 0.19) * 0.05 + (pointer.x - 0.5) * 0.06, y: cy + 0.04 + Math.sin(t * 0.23) * 0.04, r: 0.36, c: colors[1], a: 0.2 * roomDim },
        { x: 0.5 + Math.sin(t * 0.07) * 0.35, y: 0.12 + Math.cos(t * 0.09) * 0.08, r: 0.45, c: colors[2], a: 0.1 * roomDim },
      ];
      for (const gl of glows.values()) {
        lights.push({ x: gl.x, y: gl.y, r: Math.min(0.55, gl.r * 1.5 + 0.08), c: gl.c, a: 0.34 * gl.a });
      }

      // 1. The light map.
      lg.globalCompositeOperation = "source-over";
      lg.clearRect(0, 0, W, H);
      lg.globalCompositeOperation = "lighter";
      const span = Math.max(W, H);
      lights.forEach((L, i) => {
        const x = L.x * W, y = L.y * H;
        const r = L.r * span * (i < 3 ? 0.8 + shown * 0.4 : 1);
        const k = i < 3 ? 0.55 + shown * 0.7 : 1;
        const grad = lg.createRadialGradient(x, y, 0, x, y, r);
        grad.addColorStop(0, rgba(L.c, L.a * k));
        grad.addColorStop(0.45, rgba(L.c, L.a * 0.4 * k));
        grad.addColorStop(1, rgba(L.c, 0));
        lg.fillStyle = grad;
        lg.fillRect(0, 0, W, H);
      });

      g.globalCompositeOperation = "source-over";
      g.clearRect(0, 0, W, H);
      g.drawImage(lightCv, 0, 0);

      // 2. The grid, tinted by the light and invisible where there is none.
      const snapNow = companion.get();
      const agent = snapNow.mode === "agent";
      const step = agent ? 20 : 28; // 40 / 56 CSS px: the agent's room is a finer, more technical grid
      const oy = -((scroll.shown * 0.5 * scale) % step);
      const ox = (pointer.x - 0.5) * -6;
      gg.globalCompositeOperation = "source-over";
      gg.clearRect(0, 0, W, H);
      gg.fillStyle = "rgba(255,255,255,0.55)";
      for (let x = ((ox % step) + step) % step; x < W; x += step) gg.fillRect(Math.round(x), 0, 1, H);
      for (let y = ((oy % step) + step) % step; y < H; y += step) gg.fillRect(0, Math.round(y), W, 1);
      // Brighter ticks where the lines cross, like a drafting mat.
      gg.fillStyle = "#fff";
      for (let x = ((ox % step) + step) % step; x < W; x += step)
        for (let y = ((oy % step) + step) % step; y < H; y += step) gg.fillRect(Math.round(x) - 1, Math.round(y) - 1, 3, 3);
      gg.globalCompositeOperation = "source-in";
      gg.drawImage(lightCv, 0, 0);
      g.globalCompositeOperation = "lighter";
      g.globalAlpha = Math.min(1, 0.6 + scroll.boost * 0.4);
      g.drawImage(gridCv, 0, 0);
      // Agent mode: a scan line sweeps the grid while it works (and slowly while it waits).
      if (agent) {
        const period = snapNow.ai === "idle" ? 9 : 3.2;
        const sy = ((t % period) / period) * (H + 60) - 30;
        // Soft-edged: nested bands, each a little brighter toward the middle.
        for (const [hh, al] of [[22, 0.35], [12, 0.45], [5, 0.5]] as const) {
          g.save();
          g.beginPath(); g.rect(0, sy - hh, W, hh * 2); g.clip();
          g.globalAlpha = al;
          g.drawImage(gridCv, 0, 0);
          g.restore();
        }
      }
      g.globalAlpha = 1;

      // 3. Glyph dust, only where the composer's light falls; it carries the companion's feeling.
      const feeling = (document.querySelector<HTMLElement>(".sk-companion")?.dataset.emotion) || document.documentElement.dataset.aiMood || "calm";
      const md = MOOD_DUST[feeling];
      const set = md?.set || GLYPHS;
      const sp = md?.speed ?? 1;
      g.globalCompositeOperation = "source-over";
      g.font = `${cell}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      g.textAlign = "center";
      for (const d of dust) {
        if (!reduce) d.y += (md?.fall ? 1 : -1) * d.sp * 0.016 * (0.6 + shown) * sp;
        if (md?.jitter && !reduce) d.x += (Math.random() - 0.5) * 0.0015;
        if (d.y < -0.02) { d.y = 1.02; d.x = Math.random(); }
        if (d.y > 1.03) { d.y = -0.01; d.x = Math.random(); }
        if (now > d.swap || !set.includes(d.ch)) { d.ch = set[Math.floor(Math.random() * set.length)]; d.swap = now + 1500 + Math.random() * 5000; }
        let lit = 0, col = colors[0];
        for (let i = 0; i < 2; i++) {
          const L = lights[i];
          const dist = Math.hypot((d.x - L.x) * 1.6, d.y - L.y);
          const v = Math.max(0, 1 - dist / (L.r * 0.9));
          if (v > lit) { lit = v; col = L.c; }
        }
        if (lit < 0.05) continue;
        const flicker = 0.6 + 0.4 * Math.sin(t * 2 + d.ph);
        g.fillStyle = rgba(col, lit * flicker * (0.2 + shown * 0.22) * roomDim);
        g.fillText(d.ch, d.x * W, d.y * H);
      }

      // 4. What it's working on: words assemble from scrambled glyphs beside the conversation,
      //    linked like a little thought graph, then dissolve.
      const topic = snapNow.topic;
      const busy = snapNow.ai !== "idle" && snapNow.ai !== "error";
      const topicKey = topic ? topic.kind + topic.words.join(" ") : "";
      if (topicKey !== lastTopic) { lastTopic = topicKey; wordIdx = 0; nextWord = now; }
      if (topic && busy && now > nextWord && words.length < 6) {
        nextWord = now + (topic.kind === "browse" || topic.kind === "search" ? 1100 : 1500);
        const spot = wordSpot();
        if (spot) {
          const w = topic.words[wordIdx++ % topic.words.length];
          words.push({ text: (KIND_MARK[topic.kind] ?? "") + w, x: spot.x, y: spot.y, born: now, life: 6000, c: topic.kind === "browse" ? 0 : topic.kind === "search" ? 1 : 2 });
        }
      }
      if (words.length) {
        g.font = `600 ${cell}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        g.textAlign = "left";
        for (let i = words.length - 1; i >= 0; i--) if (now - words[i].born > words[i].life) words.splice(i, 1);
        const alphaOf = (w: Word) => {
          const age = now - w.born;
          return Math.min(1, age / 400) * Math.min(1, (w.life - age) / 1200);
        };
        // Links between consecutive thoughts.
        g.lineWidth = 0.6;
        for (let i = 1; i < words.length; i++) {
          const a = words[i - 1], b = words[i];
          g.strokeStyle = rgba(colors[b.c], 0.22 * Math.min(alphaOf(a), alphaOf(b)));
          g.beginPath(); g.moveTo(a.x * W, a.y * H); g.lineTo(b.x * W, b.y * H); g.stroke();
        }
        for (const w of words) {
          const age = now - w.born;
          const a = alphaOf(w);
          w.y -= reduce ? 0 : 0.00006;
          // Each letter scrambles until it "locks in", left to right.
          let shownText = "";
          for (let k = 0; k < w.text.length; k++) {
            const locked = age > 180 + k * 55;
            shownText += locked || w.text[k] === " " ? w.text[k] : GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
          }
          const x = w.x * W, y = w.y * H;
          g.fillStyle = rgba(colors[w.c], 0.75 * a);
          g.beginPath(); g.arc(x, y, 1.4, 0, Math.PI * 2); g.fill();
          g.fillStyle = rgba([235, 238, 255], 0.5 * a);
          g.fillText(shownText, x + 5, y + 3);
        }
      }
    };
    /** A free spot for a word: in the side bands beside the conversation, away from other words. */
    const wordSpot = () => {
      const content = document.querySelector<HTMLElement>("[data-companion-content]")?.getBoundingClientRect()
        ?? document.querySelector<HTMLElement>("[data-companion-perch]")?.getBoundingClientRect();
      const side = document.querySelector<HTMLElement>("[data-companion-sidebar]")?.getBoundingClientRect();
      const left0 = (side && side.width && side.left >= 0 ? side.right : 0) + 24;
      const bands: [number, number][] = [];
      if (content && content.width) {
        if (content.left - left0 > 150) bands.push([left0, content.left - 130]);
        if (innerWidth - content.right > 170) bands.push([content.right + 24, innerWidth - 150]);
      }
      if (!bands.length) return null;
      for (let i = 0; i < 10; i++) {
        const [a, b] = bands[Math.floor(Math.random() * bands.length)];
        const x = (a + Math.random() * Math.max(1, b - a)) / innerWidth;
        const y = 0.14 + Math.random() * 0.62;
        // Keep clear of the other words (they're wide, so mostly sideways).
        if (words.every((w) => Math.abs(w.y - y) > 0.07 || Math.abs(w.x - x) > 0.16)) return { x, y };
      }
      return null;
    };
    const onVisible = () => { cancelAnimationFrame(frame); if (!document.hidden) frame = requestAnimationFrame(draw); };
    document.addEventListener("visibilitychange", onVisible);
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      unsub();
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return <canvas ref={ref} className="sk-aurora" aria-hidden="true" />;
}
