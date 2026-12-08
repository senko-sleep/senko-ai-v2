"use client";

/**
 * A small digital life-form that lives on every page: it floats, explores, perches on the
 * interface, watches what you do, sleeps when you leave, and shows what the AI is feeling.
 * Rendering is procedural (WebGL, see orb-renderer); behaviour is a little physics + a mind.
 */

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { companion, PALETTES, type CompanionSnapshot, type Emotion } from "@/lib/companion/bus";
import { hexToRgb, OrbRenderer, type OrbLook } from "./orb-renderer";

const STORE = "senko.companion";
interface Saved { fx: number; fy: number; pinned: boolean; dismissed: boolean; muted: boolean }
const load = (): Saved => {
  try { return { fx: 0.9, fy: 0.62, pinned: false, dismissed: false, muted: false, ...JSON.parse(localStorage.getItem(STORE) || "{}") }; }
  catch { return { fx: 0.9, fy: 0.62, pinned: false, dismissed: false, muted: false }; }
};
const save = (s: Saved) => { try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* private mode */ } };

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
/** Frame-rate independent easing toward a value. */
const approach = (cur: number, to: number, rate: number, dt: number) => cur + (to - cur) * (1 - Math.exp(-rate * dt));

/** How each emotion holds its face and body. */
interface Face {
  open: number; smile: number; eye: number; skew: number; energy: number; wobble: number; bright: number;
  /** Resting mouth curve (-1 frown .. 1 smile) and how visible it is. */
  curve: number; show: number;
  blush?: number; anger?: number; sad?: number; love?: number;
  lid?: number; smirk?: number; dizzy?: number; wink?: number; squeeze?: number;
  /** Mouth held open (yawns, gasps) when it isn't talking. */
  gape?: number;
}
const FACES: Record<Emotion, Face> = {
  calm: { open: 0.92, smile: 0, eye: 1, skew: 0, energy: 0.35, wobble: 0, bright: 1, curve: 0.45, show: 0.65 },
  curious: { open: 1, smile: 0, eye: 1.08, skew: 0.35, energy: 0.55, wobble: 0.1, bright: 1.05, curve: 0.1, show: 0.55 },
  happy: { open: 1, smile: 1, eye: 1.05, skew: 0, energy: 0.7, wobble: 0.25, bright: 1.1, curve: 1, show: 1 },
  confused: { open: 0.85, smile: 0, eye: 0.95, skew: -0.9, energy: 0.45, wobble: 0.15, bright: 0.95, curve: -0.35, show: 0.85 },
  thinking: { open: 0.7, smile: 0, eye: 0.95, skew: 0.2, energy: 0.95, wobble: 0.05, bright: 1.05, curve: -0.15, show: 0.5 },
  listening: { open: 1, smile: 0.15, eye: 1.1, skew: 0, energy: 0.6, wobble: 0.05, bright: 1.05, curve: 0.5, show: 0.6 },
  speaking: { open: 0.95, smile: 0.35, eye: 1, skew: 0, energy: 0.85, wobble: 0.12, bright: 1.12, curve: 0.5, show: 0.6 },
  surprised: { open: 1, smile: 0, eye: 1.35, skew: 0, energy: 0.9, wobble: 0.6, bright: 1.2, curve: 0, show: 0 },
  sleepy: { open: 0, smile: 0, eye: 1, skew: 0, energy: 0.12, wobble: 0, bright: 0.62, curve: 0, show: 0.4 },
  blush: { open: 1, smile: 0, eye: 1, skew: 0, energy: 0.7, wobble: 0.3, bright: 1.08, curve: 0.55, show: 1, blush: 1, squeeze: 1 },
  mad: { open: 1, smile: 0, eye: 1.02, skew: 0, energy: 1, wobble: 0.3, bright: 1.1, curve: -0.9, show: 1, anger: 1 },
  sad: { open: 0.85, smile: 0, eye: 1.05, skew: 0, energy: 0.2, wobble: 0, bright: 0.85, curve: -1, show: 1, sad: 1 },
  love: { open: 1, smile: 0, eye: 1.1, skew: 0, energy: 0.8, wobble: 0.2, bright: 1.15, curve: 1, show: 1, love: 1, blush: 0.55 },
  excited: { open: 1, smile: 0.5, eye: 1.22, skew: 0, energy: 1, wobble: 0.4, bright: 1.2, curve: 1, show: 1 },
  drowsy: { open: 0.75, smile: 0, eye: 1, skew: 0, energy: 0.2, wobble: 0, bright: 0.8, curve: 0.1, show: 0.5, lid: 0.85 },
  yawn: { open: 0.12, smile: 0, eye: 1, skew: 0, energy: 0.25, wobble: 0.05, bright: 0.85, curve: 0, show: 0, gape: 0.95 },
  wink: { open: 1, smile: 0.2, eye: 1.02, skew: 0, energy: 0.6, wobble: 0.15, bright: 1.08, curve: 0.9, show: 1, wink: 1 },
  smug: { open: 1, smile: 0, eye: 1, skew: 0, energy: 0.5, wobble: 0.05, bright: 1.05, curve: 0.5, show: 1, lid: 0.8, smirk: 0.7 },
  hum: { open: 1, smile: 1, eye: 1, skew: 0, energy: 0.55, wobble: 0.1, bright: 1.05, curve: 0.2, show: 0, gape: 0.18 },
  dizzy: { open: 1, smile: 0, eye: 1.05, skew: 0, energy: 0.8, wobble: 0.55, bright: 1.05, curve: -0.2, show: 1, dizzy: 1 },
  focused: { open: 0.9, smile: 0, eye: 0.95, skew: 0, energy: 0.9, wobble: 0.05, bright: 1.08, curve: 0, show: 0.7, lid: 0.3 },
};
/** Little moments it has on its own while nothing is happening; picked so it never repeats itself. */
const MICRO: { emotion: Emotion; ms: [number, number]; weight: number; idleOnly?: number }[] = [
  { emotion: "wink", ms: [650, 900], weight: 2 },
  { emotion: "smug", ms: [1400, 2200], weight: 1.5 },
  { emotion: "hum", ms: [1800, 3200], weight: 2 },
  { emotion: "curious", ms: [1200, 2000], weight: 2 },
  { emotion: "happy", ms: [900, 1600], weight: 1.5 },
  { emotion: "yawn", ms: [1900, 2500], weight: 3, idleOnly: 12_000 },
];
/** Strong feelings the AI reports show for a while, then settle back to calm. */
const PASSING: Emotion[] = ["blush", "mad", "sad", "love", "excited", "surprised", "wink", "smug", "hum", "dizzy", "yawn", "drowsy", "focused"];

type Behaviour = "hover" | "wander" | "follow" | "perch" | "inspect" | "rest" | "sleep" | "drag" | "point";

export default function Companion() {
  const pathname = usePathname();
  const router = useRouter();
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const hit = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [menu, setMenu] = useState(false);
  const [asking, setAsking] = useState(false);
  const [bubble, setBubble] = useState<{ text: string; shown: number } | null>(null);
  const [side, setSide] = useState<"left" | "right">("left");
  const [label, setLabel] = useState("Resting");
  const [mode, setModeState] = useState(companion.get().mode);
  useEffect(() => companion.subscribe((s) => setModeState(s.mode)), []);
  const savedRef = useRef<Saved | null>(null);
  const mind = useRef({
    behaviour: "hover" as Behaviour,
    until: 0,
    lastActive: performance.now(),
    reaction: null as { emotion: Emotion; until: number } | null,
    pointer: { x: -1, y: -1, t: 0 },
    scrollLook: 0,
    talking: 0,
    hop: 0,
    moodAt: 0,
    pet: 0,
    pokes: [] as number[],
  });
  savedRef.current = saved;

  useEffect(() => { setSaved(load()); }, []);
  const update = useCallback((patch: Partial<Saved>) => {
    setSaved((cur) => { const next = { ...(cur || load()), ...patch }; save(next); return next; });
  }, []);

  // A navigation is something new to look at.
  useEffect(() => {
    companion.pulse("navigate");
    mind.current.reaction = { emotion: "curious", until: performance.now() + 2200 };
    mind.current.behaviour = "wander";
    mind.current.until = 0;
  }, [pathname]);

  // ── The living loop ────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!saved || saved.dismissed || !canvas.current || !host.current) return;
    const el = host.current;
    const cv = canvas.current;
    let renderer: OrbRenderer | null = null;
    try { renderer = new OrbRenderer(cv); } catch { renderer = null; }
    const webgl = !!renderer?.ok;
    el.dataset.renderer = webgl ? "webgl" : "css";

    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const small = () => window.innerWidth < 640;
    const size = () => (small() ? 64 : 88);
    // Quality: start from the device and adapt to the frame time we actually get.
    const cores = navigator.hardwareConcurrency || 4;
    // The canvas is tiny, so even modest devices can afford a sharp image; adaptivity guards the rest.
    const ratioCap = Math.min(Math.max(window.devicePixelRatio || 1, 1.5), cores <= 2 ? 1.5 : 2);
    let ratio = ratioCap;
    let frameAvg = 16;

    const W = () => window.innerWidth, H = () => window.innerHeight;
    const s0 = savedRef.current!;
    const p = { x: s0.fx * W(), y: s0.fy * H() };
    const v = { x: 0, y: 0 };
    let target = { x: p.x, y: p.y };
    let stiffness = 6, damping = 4.2;
    const look = { x: 0, y: 0, tx: 0, ty: 0, nextSaccade: 0 };
    const face = {
      open: 1, smile: 0, eye: 1, skew: 0, energy: 0.4, wobble: 0, bright: 1, mouth: 0, tilt: 0, sx: 1, sy: 1,
      blush: 0, anger: 0, sad: 0, love: 0, curve: 0.4, show: 0.6, tear: -1, pointDir: 0, pointAmt: 0,
      lid: 0, smirk: 0, dizzy: 0, wink: 0, agent: 0, glasses: 0, cap: 0, squeeze: 0,
    };
    let nextMicro = performance.now() + rand(6000, 11000);
    let lastMicro: Emotion | null = null;
    let dizzyOnLanding = false;
    // Liquid: droplets (screen px, velocity px/s, radius in body radii) that trail behind when it
    // moves fast and fly apart when it pops. Real springs, gravity and drag.
    const drops = Array.from({ length: 8 }, () => ({ x: 0, y: 0, vx: 0, vy: 0, r: 0, r0: 0 }));
    const dropBuf = new Float32Array(24);
    let liquid = 0;
    let popAt = 0; // 0 = not popped
    let bodyS = 1;
    const prevP = { x: 0, y: 0 };
    const mv = { x: 0, y: 0 };
    const popNow = (now: number) => {
      if (popAt) return;
      popAt = now;
      const R = size() * 0.586; // body radius in px
      drops.forEach((d, i) => {
        const a = (i / drops.length) * Math.PI * 2 + rand(-0.3, 0.3);
        const sp = rand(3.2, 6.5) * R;
        d.x = p.x + Math.cos(a) * R * 0.5; d.y = p.y + Math.sin(a) * R * 0.5;
        d.vx = Math.cos(a) * sp + v.x * 0.3; d.vy = Math.sin(a) * sp + v.y * 0.3 - R * 1.5;
        d.r = d.r0 = rand(0.16, 0.3);
      });
      m.reaction = { emotion: "surprised", until: now + 2400 };
      m.pokes = [];
      setMenu(false);
      chirp(savedRef.current!, 1400, 260);
    };
    let nextTear = 0;
    let nextHop = 0;
    let storyUntil = 0;
    // Pointing at something: where, until when, and what to do once it's there.
    let pointing: { el: Element; until: number; arrived: number; then?: () => void } | null = null;
    const pointedAt = new WeakSet<Element>();
    let nextNotice = 0;
    let blink = { next: performance.now() + rand(1500, 4000), phase: -1, double: false };
    let colors = PALETTES.calm.map(hexToRgb);
    let snap: CompanionSnapshot = companion.get();
    let last = performance.now();
    let frame = 0;
    let impact = 0;
    let dragging: { dx: number; dy: number; moved: boolean; hist: { x: number; y: number; t: number }[] } | null = null;
    let saveTimer = 0;
    const m = mind.current;

    const avoidRects = () => [...document.querySelectorAll<HTMLElement>("[data-companion-avoid]")].map((n) => n.getBoundingClientRect()).filter((r) => r.width > 0);
    const CONTENT = "h1,h2,h3,h4,p,li,a,button,input,textarea,img,video,pre,table,[role=button],[data-companion-message]";
    /** Is there something to read or press under (x, y) within radius r? Then it isn't a place to sit. */
    const overContent = (x: number, y: number, r: number) => {
      for (const [ox, oy] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) {
        const hit = document.elementsFromPoint(x + ox, y + oy).find((n) => !el.contains(n));
        if (hit?.closest(CONTENT)) return true;
      }
      return false;
    };
    const blocked = (x: number, y: number, pad = 40) =>
      avoidRects().some((r) => x > r.left - pad && x < r.right + pad && y > r.top - pad && y < r.bottom + pad) || overContent(x, y, size() * 0.55);

    /** A place to explore that keeps clear of the content column and the composer. */
    const roamPoint = () => {
      const s = size();
      const content = document.querySelector<HTMLElement>("[data-companion-content]")?.getBoundingClientRect();
      for (let i = 0; i < 14; i++) {
        let x: number, y: number;
        if (small()) {
          // Phones have little empty space: look for a clear spot anywhere, preferring the right side.
          x = rand(W() * (i < 7 ? 0.55 : 0.1), W() - s * 0.7);
          y = rand(70, H() * 0.8);
        } else {
          const sidebar = document.querySelector<HTMLElement>("[data-companion-sidebar]")?.getBoundingClientRect();
          const leftEdge = (sidebar && sidebar.width && sidebar.left >= 0 ? sidebar.right : 0) + s * 0.8;
          const leftBand = content ? [leftEdge, content.left - s * 0.6] : [leftEdge, leftEdge + W() * 0.14];
          const rightBand = content ? [content.right + s * 0.6, W() - s * 0.8] : [W() * 0.82, W() - s * 0.8];
          const bands = [rightBand, rightBand, leftBand].filter(([a, b]) => b - a > s * 0.5);
          const [a, b] = bands.length ? bands[Math.floor(Math.random() * bands.length)] : [W() - s * 2, W() - s];
          x = rand(a, b);
          y = rand(H() * 0.14, H() * 0.78);
        }
        if (!blocked(x, y)) return { x, y };
      }
      // Nowhere fully clear: the top-right corner under the header disturbs the least.
      return { x: W() - size() * 0.8, y: small() ? 100 : H() * 0.3 };
    };
    const home = () => {
      const sv = savedRef.current!;
      if (sv.pinned) return { x: sv.fx * W(), y: sv.fy * H() };
      return roamPoint();
    };
    const perchOn = (r: DOMRect, where: "top-right" | "beside") => {
      const s = size();
      if (where === "top-right") {
        // Beside the composer when there's room (it never covers the text above it), else just above it.
        if (r.right + s * 1.3 < W()) return { x: r.right + s * 0.8, y: clamp(r.top + r.height / 2 - s * 0.35, s, H() - s) };
        return { x: clamp(r.right - s * 1.25, s, W() - s), y: clamp(r.top - s * 0.95, s, H() - s) };
      }
      const x = r.right + s * 0.9 < W() ? r.right + s * 0.75 : r.left - s * 0.75;
      return { x: clamp(x, s * 0.7, W() - s * 0.7), y: clamp(r.top + s * 0.4, s, H() - s) };
    };

    let nextClearCheck = 0;
    let wasAsleep = false;
    const choose = (now: number) => {
      // Carrying something into the chat: it goes exactly where it's told.
      const held = companion.held();
      if (held) { m.behaviour = "point"; target = { x: held.x, y: held.y }; stiffness = 16; damping = 7.5; m.lastActive = now; return; }
      if (pointing) {
        const r = pointing.el.isConnected ? pointing.el.getBoundingClientRect() : null;
        if (!r || now > pointing.until) { pointing.el.classList.remove("sk-companion-pointed"); pointing = null; companion.clearPoint(); m.until = 0; }
        else {
          m.behaviour = "point";
          const s = size();
          // Beside it, on whichever side has room, a little above center.
          const right = r.right + s * 0.95 < W();
          target = { x: right ? r.right + s * 0.75 : Math.max(s * 0.7, r.left - s * 0.75), y: clamp(r.top + r.height / 2 - s * 0.15, s * 0.7, H() - s * 0.7) };
          if (!right && r.left - s * 0.75 < s * 0.7) target = { x: clamp(r.left + r.width / 2, s, W() - s), y: r.bottom + s * 0.75 < H() ? r.bottom + s * 0.7 : r.top - s * 0.7 };
          stiffness = 11; damping = 6.5;
          return;
        }
      }
      // Things that need you: the companion points them out once.
      if (now > nextNotice) {
        nextNotice = now + 900;
        const dialog = document.querySelector(".sk [role=alertdialog]");
        if (dialog && !pointedAt.has(dialog)) { pointedAt.add(dialog); companion.point(dialog); }
      }
      const sleeping = now - m.lastActive > 45_000 && snap.ai === "idle";
      const composer = document.querySelector<HTMLElement>("[data-companion-perch]")?.getBoundingClientRect();
      const latest = [...document.querySelectorAll<HTMLElement>("[data-companion-message]")].pop()?.getBoundingClientRect();
      if (sleeping) {
        m.behaviour = "sleep";
        const sv = savedRef.current!;
        target = sv.pinned ? home() : { x: W() - size() * 0.9, y: H() - size() * (small() ? 3.2 : 1.4) };
        if (!sv.pinned && blocked(target.x, target.y)) target = { x: W() - size() * 0.9, y: H() * 0.45 };
        stiffness = 2.5; damping = 3.2;
        return;
      }
      if (savedRef.current!.pinned && snap.ai === "idle") {
        m.behaviour = "rest"; target = home(); stiffness = 9; damping = 6; m.until = now + 4000; return;
      }
      if ((snap.ai === "listening" || snap.ai === "thinking") && composer && composer.width) {
        m.behaviour = "perch";
        target = perchOn(composer, "top-right");
        stiffness = 10; damping = 6.5; m.until = now + 1200; return;
      }
      if ((snap.ai === "speaking" || snap.ai === "voice") && latest && latest.bottom > 0 && latest.top < H()) {
        m.behaviour = "inspect";
        target = perchOn(latest, "beside");
        if (small()) target = { x: W() - size() * 0.9, y: clamp(latest.top, 80, H() * 0.5) };
        stiffness = 7; damping = 5.5; m.until = now + 1500; return;
      }
      // Wherever it is drifting, it must not settle on top of something you're reading.
      if (!savedRef.current!.pinned && (m.behaviour === "hover" || m.behaviour === "wander" || m.behaviour === "rest") && now > nextClearCheck) {
        nextClearCheck = now + 700;
        if (blocked(target.x, target.y, 8)) { m.behaviour = "wander"; target = roamPoint(); stiffness = 4; damping = 3.6; m.until = now + rand(4000, 8000); return; }
      }
      if (now < m.until) return;
      // Idle: a weighted, never-quite-repeating choice of what to do next.
      const cursorRecent = now - m.pointer.t < 2500 && m.pointer.x >= 0;
      const roll = Math.random();
      if (cursorRecent && roll < 0.22 && !small()) {
        m.behaviour = "follow"; stiffness = 3.5; damping = 3.4; m.until = now + rand(2500, 5000);
      } else if (roll < 0.55) {
        m.behaviour = "wander"; target = roamPoint(); stiffness = rand(2.2, 4.5); damping = rand(2.6, 3.8); m.until = now + rand(4000, 9000);
      } else if (roll < 0.75 && composer && composer.width && !small()) {
        m.behaviour = "rest"; target = perchOn(composer, "top-right"); stiffness = 5; damping = 4.5; m.until = now + rand(5000, 10000);
      } else {
        m.behaviour = "hover"; stiffness = 4; damping = 4; m.until = now + rand(3000, 7000);
      }
      if (reduce) { stiffness *= 0.6; m.until += 6000; }
    };

    const emotionNow = (now: number): Emotion => {
      if (m.behaviour === "sleep") return "sleepy";
      if (m.reaction && now < m.reaction.until) return m.reaction.emotion;
      if (m.pet > 3.5) return "love";
      if (m.pet > 1) return "blush";
      if (snap.mode === "agent" && (snap.ai === "thinking" || snap.ai === "speaking")) return "focused";
      switch (snap.ai) {
        case "thinking": return "thinking";
        case "speaking": case "voice": return "speaking";
        case "listening": return "listening";
        case "error": return "confused";
        default:
          if (snap.mood === "sleepy") return "drowsy";
          // A feeling lingers for a little while after the reply, then it settles.
          if (PASSING.includes(snap.mood) && now - m.moodAt > 9_000) return now - m.lastActive > 22_000 ? "drowsy" : "calm";
          if (snap.mood === "calm" && now - m.lastActive > 22_000) return "drowsy"; // nodding off before it sleeps
          return snap.mood;
      }
    };

    const unsub = companion.subscribe((s) => {
      const prev = snap;
      snap = s;
      const now = performance.now();
      if (s.mood !== prev.mood) m.moodAt = now;
      // It makes the face it just typed: ">///<" blushes, "T_T" tears up.
      if (s.emote && s.emote !== prev.emote) { m.reaction = { emotion: s.emote.emotion, until: now + s.emote.ms }; if (s.emote.emotion === "excited") m.hop = 1; wake(now); }
      if (s.point && s.point !== prev.point) {
        pointing?.el.classList.remove("sk-companion-pointed");
        pointing = { el: s.point.el, until: now + 3600, arrived: 0, then: s.point.then };
        s.point.el.classList.add("sk-companion-pointed");
        m.reaction = { emotion: "excited", until: now + 1200 };
        if (s.point.say) setBubble({ text: s.point.say, shown: 0 });
        wake(now);
      }
      if (s.pulse && s.pulse !== prev.pulse) {
        if (s.pulse.kind === "done") { m.reaction = { emotion: PASSING.includes(s.mood) ? s.mood : "happy", until: now + 2600 }; m.hop = 1; }
        if (s.pulse.kind === "error") m.reaction = { emotion: "sad", until: now + 4000 };
        if (s.pulse.kind === "images") {
          m.reaction = { emotion: "excited", until: now + 2500 }; m.hop = 1;
          // Show off the new pictures once they've laid out.
          setTimeout(() => {
            const msgs = document.querySelectorAll("[data-companion-message]");
            const img = msgs[msgs.length - 1]?.querySelector("img, video");
            if (img) companion.point(img);
          }, 700);
        }
        if (s.pulse.kind === "message") m.reaction = { emotion: "curious", until: now + 1500 };
        wake(now);
      }
      if (s.ai !== prev.ai) { m.until = 0; if (s.ai !== "idle") wake(now); }
    });

    function wake(now: number) {
      if (m.behaviour === "sleep") {
        m.reaction = { emotion: "surprised", until: now + 900 };
        impact = 1;
        m.behaviour = "hover";
        m.until = 0;
      }
      m.lastActive = now;
    }

    const onPointer = (e: PointerEvent) => {
      const now = performance.now();
      // Petting: rubbing the cursor over it makes it blush, then fall in love.
      if (!dragging && m.pointer.x >= 0 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < size() * 0.5) {
        m.pet = Math.min(6, m.pet + Math.hypot(e.clientX - m.pointer.x, e.clientY - m.pointer.y) / 160);
        if (m.pet > 1 && Math.random() < 0.02) chirp(savedRef.current!, 520, 700);
      }
      m.pointer = { x: e.clientX, y: e.clientY, t: now };
      wake(now);
      if (dragging) {
        const sv = savedRef.current!;
        if (!dragging.moved && Math.hypot(e.clientX - dragging.dx - p.x, e.clientY - dragging.dy - p.y) > 4) dragging.moved = true;
        p.x = e.clientX - dragging.dx; p.y = e.clientY - dragging.dy;
        dragging.hist.push({ x: p.x, y: p.y, t: now });
        if (dragging.hist.length > 6) dragging.hist.shift();
        void sv;
      }
    };
    const onDown = (e: PointerEvent) => {
      const now = performance.now();
      wake(now);
      if (el.contains(e.target as Node)) return;
      // Something happened nearby: glance at it, and give a tiny start if it was close.
      look.tx = clamp((e.clientX - p.x) / 300, -1, 1); look.ty = clamp(-(e.clientY - p.y) / 300, -1, 1);
      look.nextSaccade = now + 900;
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 260) { impact = Math.max(impact, 0.5); m.reaction = { emotion: "curious", until: now + 900 }; }
    };
    let lastScroll = 0;
    const onScroll = () => {
      const now = performance.now();
      wake(now);
      const y = (document.scrollingElement?.scrollTop || 0);
      m.scrollLook = clamp((y - lastScroll) / 40, -1, 1) || (Math.random() < 0.5 ? -0.6 : 0.6);
      lastScroll = y;
      look.nextSaccade = now + 700;
    };
    const onKey = () => wake(performance.now());
    const onVisible = () => { if (!document.hidden) { last = performance.now(); frame = requestAnimationFrame(loop); } else cancelAnimationFrame(frame); };
    window.addEventListener("pointermove", onPointer, { passive: true });
    window.addEventListener("pointerdown", onDown, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("keydown", onKey, { passive: true });
    document.addEventListener("visibilitychange", onVisible);

    // Drag to move it; a fling keeps its momentum. Where it lands becomes its spot.
    const onGrab = (e: PointerEvent) => {
      if (e.button !== 0) return;
      (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
      dragging = { dx: e.clientX - p.x, dy: e.clientY - p.y, moved: false, hist: [{ x: p.x, y: p.y, t: performance.now() }] };
      m.behaviour = "drag";
    };
    const onRelease = () => {
      if (!dragging) return;
      const d = dragging;
      dragging = null;
      if (!d.moved) {
        const now = performance.now();
        m.pokes = [...m.pokes.filter((t) => now - t < 1600), now];
        m.behaviour = "hover"; m.until = 0;
        if (m.pokes.length >= 3) {
          // Poked too many times: it puffs up and gets mad.
          m.pokes = [];
          m.reaction = { emotion: "mad", until: now + 3200 };
          impact = 1;
          setMenu(false);
          chirp(savedRef.current!, 300, 180);
          return;
        }
        impact = Math.max(impact, 0.35);
        setMenu((o) => !o);
        chirp(savedRef.current!, 660, 990);
        return;
      }
      const a = d.hist[0], b = d.hist[d.hist.length - 1];
      const dt = Math.max(16, b.t - a.t) / 1000;
      v.x = clamp((b.x - a.x) / dt, -2600, 2600); v.y = clamp((b.y - a.y) / dt, -2600, 2600);
      dizzyOnLanding = Math.hypot(v.x, v.y) > 1300;
      m.behaviour = "rest"; m.until = performance.now() + 6000;
      flung = true;
      m.reaction = { emotion: "happy", until: performance.now() + 1400 };
    };
    let flung = false;
    const hitEl: HTMLElement = hit.current ?? cv;
    const onPop = () => popNow(performance.now());
    hitEl.addEventListener("dblclick", onPop);
    hitEl.addEventListener("pointerdown", onGrab);
    hitEl.addEventListener("pointerup", onRelease);
    hitEl.addEventListener("pointercancel", onRelease);

    function loop(now: number) {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = now / 1000;
      frameAvg = frameAvg * 0.95 + (dt * 1000) * 0.05;
      // Adaptive quality: drop resolution when frames get slow, recover when there is headroom.
      if (frameAvg > 24 && ratio > 0.75) { ratio = Math.max(0.75, ratio - 0.25); frameAvg = 16; }
      else if (frameAvg < 13 && ratio < ratioCap) { ratio = Math.min(ratioCap, ratio + 0.25); frameAvg = 16; }

      if (m.behaviour !== "drag") choose(now);
      const s = size();

      // Movement: a damped spring toward the target, plus organic drift.
      if (m.behaviour === "follow" && m.pointer.x >= 0) {
        const dx = m.pointer.x - p.x, dy = m.pointer.y - p.y;
        const dist = Math.hypot(dx, dy) || 1;
        const keep = 150;
        target = { x: m.pointer.x - (dx / dist) * keep, y: m.pointer.y - (dy / dist) * keep };
        if (blocked(target.x, target.y)) target = { x: p.x, y: p.y };
      }
      // Never sit on top of something you're about to click.
      if (m.pointer.x >= 0 && now - m.pointer.t < 600 && m.behaviour !== "drag") {
        const near = Math.hypot(m.pointer.x - p.x, m.pointer.y - p.y);
        if (near < s * 1.1 && !el.matches(":hover")) {
          const under = document.elementsFromPoint(p.x, p.y).find((n) => !el.contains(n));
          if (under?.closest("a,button,input,textarea,select,[role=button],[contenteditable=true]")) {
            const away = Math.atan2(p.y - m.pointer.y, p.x - m.pointer.x);
            target = { x: clamp(p.x + Math.cos(away) * s * 2, s, W() - s), y: clamp(p.y + Math.sin(away) * s * 2, s, H() - s) };
            m.until = now + 1500;
            m.reaction = { emotion: "surprised", until: now + 500 };
          }
        }
      }
      if (m.behaviour !== "drag") {
        const ax = (target.x - p.x) * stiffness - v.x * damping;
        const ay = (target.y - p.y) * stiffness - v.y * damping;
        const before = Math.hypot(v.x, v.y);
        v.x += ax * dt; v.y += ay * dt;
        if (flung) { v.x *= 0.985; v.y *= 0.985; }
        p.x += v.x * dt; p.y += v.y * dt;
        // Bounce off the screen edges with a squish.
        const r = s * 0.5;
        // Hit a wall hard enough and it bursts.
        if ((p.x < r || p.x > W() - r) && Math.abs(v.x) > 1900) popNow(now);
        if ((p.y < r || p.y > H() - r) && Math.abs(v.y) > 1900) popNow(now);
        if (p.x < r || p.x > W() - r) { p.x = clamp(p.x, r, W() - r); v.x *= -0.45; impact = Math.max(impact, Math.min(1, Math.abs(v.x) / 900)); }
        if (p.y < r || p.y > H() - r) { p.y = clamp(p.y, r, H() - r); v.y *= -0.45; impact = Math.max(impact, Math.min(1, Math.abs(v.y) / 900)); }
        const after = Math.hypot(v.x, v.y);
        if (before > 220 && after < 60) impact = Math.max(impact, before / 900);
        if (flung && after < 30) {
          flung = false;
          if (dizzyOnLanding) { dizzyOnLanding = false; m.reaction = { emotion: "dizzy", until: now + 2600 }; }
          if (savedRef.current!.pinned || m.behaviour === "rest") update({ fx: p.x / W(), fy: p.y / H(), pinned: true });
        }
      }
      impact = approach(impact, 0, 3.2, dt);
      m.hop = approach(m.hop, 0, 2.5, dt);
      m.pet = approach(m.pet, 0, 0.35, dt);

      // Little unprompted moments, only when nothing else is going on.
      if (now > nextMicro) {
        nextMicro = now + rand(7000, 15000);
        const idleFor = now - m.lastActive;
        const quiet = snap.ai === "idle" && !(m.reaction && now < m.reaction.until) && !pointing && m.pet < 0.5
          && (m.behaviour === "hover" || m.behaviour === "wander" || m.behaviour === "rest" || m.behaviour === "follow");
        if (quiet && !reduce) {
          const pool = MICRO.filter((x) => x.emotion !== lastMicro && (!x.idleOnly || idleFor > x.idleOnly));
          let roll = Math.random() * pool.reduce((a, x) => a + x.weight * (x.emotion === "yawn" && idleFor > 22_000 ? 3 : 1), 0);
          for (const x of pool) {
            roll -= x.weight * (x.emotion === "yawn" && idleFor > 22_000 ? 3 : 1);
            if (roll <= 0) { m.reaction = { emotion: x.emotion, until: now + rand(x.ms[0], x.ms[1]) }; lastMicro = x.emotion; break; }
          }
          if (idleFor > 22_000) nextMicro = now + rand(5000, 9000); // drowsier, yawns come more often
        }
      }

      // Face and body follow the emotion.
      const emotion = emotionNow(now);
      const f = FACES[emotion];
      const level = snap.level;
      m.talking = snap.ai === "speaking" ? 0.25 + 0.35 * Math.abs(Math.sin(t * 13) * Math.sin(t * 7.3)) : snap.ai === "voice" ? level : 0;
      face.mouth = approach(face.mouth, m.talking, 18, dt);
      face.smile = approach(face.smile, f.smile, 6, dt);
      face.eye = approach(face.eye, f.eye * (1 + level * 0.08), 8, dt);
      face.skew = approach(face.skew, f.skew, 5, dt);
      face.energy = approach(face.energy, f.energy + level * 0.3, 3, dt);
      face.bright = approach(face.bright, f.bright + level * 0.15, 3, dt);
      face.wobble = approach(face.wobble, f.wobble + impact * 0.9 + level * 0.25, 6, dt);
      face.blush = approach(face.blush, f.blush ?? 0, 4, dt);
      face.anger = approach(face.anger, f.anger ?? 0, 7, dt);
      face.sad = approach(face.sad, f.sad ?? 0, 4, dt);
      face.love = approach(face.love, f.love ?? 0, 6, dt);
      face.curve = approach(face.curve, f.curve, 6, dt);
      face.show = approach(face.show, f.show, 6, dt);
      face.lid = approach(face.lid, f.lid ?? 0, 5, dt);
      face.smirk = approach(face.smirk, f.smirk ?? 0, 6, dt);
      face.dizzy = approach(face.dizzy, f.dizzy ?? 0, 8, dt);
      face.wink = approach(face.wink, f.wink ?? 0, 16, dt);
      face.squeeze = approach(face.squeeze, f.squeeze ?? 0, 14, dt);
      face.agent = approach(face.agent, snap.mode === "agent" ? 1 : 0, 3, dt);
      // Reading glasses while it looks things up; a nightcap while it tells a bedtime story.
      const lookingUp = snap.ai !== "idle" && snap.ai !== "listening" && (snap.topic?.kind === "search" || snap.topic?.kind === "browse");
      if (snap.activity === "story" && snap.ai !== "idle" && snap.ai !== "listening") storyUntil = now + 14_000;
      const story = snap.activity === "story" && now < storyUntil && m.behaviour !== "sleep";
      face.glasses = approach(face.glasses, lookingUp && !story ? 1 : 0, 4, dt);
      face.cap = approach(face.cap, story ? 1 : 0, 3, dt);
      const reacting = !!m.reaction && now < m.reaction.until;
      if (story && !reacting) { face.lid = approach(face.lid, 0.5, 3, dt); face.curve = approach(face.curve, 0.7, 3, dt); face.show = approach(face.show, 0.9, 3, dt); }
      // Yawns and hums hold the mouth open (slowly, like a real yawn).
      if (f.gape && !m.talking) face.mouth = approach(face.mouth, f.gape, emotion === "yawn" ? 3 : 8, dt);
      // Surprise opens a little "o"; it has to come from somewhere when it isn't talking.
      if (emotion === "surprised" && !m.talking) face.mouth = approach(face.mouth, 0.3, 12, dt);
      // Sad: now and then a tear rolls down.
      if (emotion === "sad") {
        if (face.tear < 0 && now > nextTear) face.tear = 0;
        if (face.tear >= 0) { face.tear += dt / 1.8; if (face.tear >= 1) { face.tear = -1; nextTear = now + rand(1500, 3500); } }
      } else face.tear = -1;
      // Excited: little bounces.
      if (emotion === "excited" && now > nextHop) { m.hop = 1; nextHop = now + rand(650, 1100); }
      // Pointing: reach toward the thing once it's close; act on it after a beat.
      if (pointing) {
        const r = pointing.el.getBoundingClientRect();
        const ex = clamp(p.x, r.left, r.right) , ey = clamp(p.y, r.top, r.bottom);
        const toX = (r.left + r.width / 2) * 0.5 + ex * 0.5, toY = (r.top + r.height / 2) * 0.5 + ey * 0.5;
        face.pointDir = Math.atan2(-(toY - p.y), toX - p.x) - face.tilt;
        const close = Math.hypot(target.x - p.x, target.y - p.y) < s * 0.6;
        face.pointAmt = approach(face.pointAmt, close ? 1 : 0.3, 6, dt);
        look.tx = clamp((toX - p.x) / 160, -1, 1); look.ty = clamp(-(toY - p.y) / 160, -1, 1); look.nextSaccade = now + 300;
        if (close && !pointing.arrived) pointing.arrived = now;
        if (pointing.then && pointing.arrived && now - pointing.arrived > 1100) { const fn = pointing.then; pointing.then = undefined; fn(); }
      } else face.pointAmt = approach(face.pointAmt, 0, 5, dt);
      const pal = PALETTES[emotion === "speaking" && snap.ai === "voice" ? "voice" : emotion].map(hexToRgb);
      colors = colors.map((c, i) => c.map((ch, j) => approach(ch, pal[i][j], 2.2, dt)) as [number, number, number]);

      // Blinks: irregular, sometimes doubled, never while asleep.
      let openTarget = f.open;
      if (emotion !== "sleepy") {
        if (blink.phase < 0 && now > blink.next) blink = { ...blink, phase: 0 };
        if (blink.phase >= 0) {
          blink.phase += dt / 0.19;
          openTarget *= Math.abs(1 - Math.min(2, blink.phase * 2)) ;
          if (blink.phase >= 1) {
            const again = !blink.double && Math.random() < 0.18;
            blink = { next: now + (again ? 140 : rand(1800, 6200)), phase: -1, double: again };
          }
        }
      } else {
        // Asleep: eyes stay closed with the odd sleepy flutter.
        openTarget = Math.sin(t * 0.7) > 0.985 ? 0.25 : 0;
      }
      face.open = blink.phase >= 0 ? openTarget : approach(face.open, openTarget, 10, dt);

      // Where it looks: the cursor, what it's inspecting, or little saccades of its own.
      if (face.glasses > 0.5 && !(m.reaction && now < m.reaction.until)) {
        // Reading: the eyes run along a line, hop back, drop to the next one.
        const line = (t * 0.55) % 1;
        look.tx = -0.75 + line * 1.5; look.ty = 0.15 - (Math.floor(t * 0.55) % 3) * 0.18; look.nextSaccade = now + 80;
      } else if (now > look.nextSaccade) {
        if (emotion === "thinking") { look.tx = rand(-0.9, -0.3); look.ty = rand(0.4, 0.9); }
        else if (emotion === "focused") { look.tx = Math.sin(t * 1.9) * 0.8; look.ty = rand(-0.1, 0.2); look.nextSaccade = now + 120; }
        else if (emotion === "dizzy") { look.tx = Math.sin(t * 5) * 0.4; look.ty = Math.cos(t * 5) * 0.3; look.nextSaccade = now + 60; }
        else if (emotion === "blush") { look.tx = Math.random() < 0.5 ? -0.8 : 0.8; look.ty = -0.5; } // shy: looks away
        else if (emotion === "sad") { look.tx = rand(-0.3, 0.3); look.ty = -0.7; }
        else if (m.pointer.x >= 0 && now - m.pointer.t < 4000 && Math.random() < 0.75) {
          look.tx = clamp((m.pointer.x - p.x) / 420, -1, 1); look.ty = clamp(-(m.pointer.y - p.y) / 420, -1, 1);
        } else if (emotion === "listening" || snap.ai === "speaking") {
          const tgt = document.querySelector<HTMLElement>(snap.ai === "listening" ? "[data-companion-perch]" : "[data-companion-message]:last-of-type")?.getBoundingClientRect();
          if (tgt) { look.tx = clamp((tgt.left + tgt.width / 2 - p.x) / 420, -1, 1); look.ty = clamp(-(tgt.top + tgt.height / 2 - p.y) / 420, -1, 1); }
        } else { look.tx = rand(-0.6, 0.6); look.ty = rand(-0.4, 0.5); }
        look.nextSaccade = now + rand(350, 2400);
      }
      if (Math.abs(m.scrollLook) > 0.05) { look.ty = -m.scrollLook * 0.8; m.scrollLook = approach(m.scrollLook, 0, 2, dt); }
      const motionLook = clamp(v.x / 900, -0.6, 0.6);
      look.x = approach(look.x, clamp(look.tx + motionLook, -1, 1), 14, dt);
      look.y = approach(look.y, look.ty, 14, dt);

      // Squash and stretch from motion; breathing; a happy hop.
      const speed = Math.hypot(v.x, v.y);
      const stretch = Math.min(0.16 + liquid * 0.12, (speed / 4200) * (1 + liquid * 0.8));
      const horiz = speed > 1 ? Math.abs(v.x) / speed : 0.5;
      const breathe = (emotion === "sleepy" ? 0.035 : 0.014) * Math.sin(t * (emotion === "sleepy" ? 1.1 : 2.1));
      const hop = Math.sin(m.hop * Math.PI) * 0.12;
      const puff = face.anger * 0.06 + face.love * 0.03 * Math.sin(t * 7);
      const droop = face.sad * 0.05 - (emotion === "yawn" ? face.mouth * 0.07 : 0);
      face.sx = approach(face.sx, 1 + stretch * (horiz - 0.5) * 2 - breathe * 0.6 - impact * 0.08 + hop * 0.4 + puff + droop * 0.5, 12, dt);
      face.sy = approach(face.sy, 1 + stretch * (0.5 - horiz) * 2 + breathe + impact * 0.06 - hop * 0.3 + puff - droop, 12, dt);
      face.tilt = approach(face.tilt, clamp(-v.x / 2600, -0.32, 0.32) + (emotion === "confused" ? 0.18 : 0) + (emotion === "curious" ? Math.sin(t * 0.9) * 0.08 : 0)
        + (emotion === "hum" ? Math.sin(t * 3.2) * 0.14 : 0) + face.cap * Math.sin(t * 0.8) * 0.07 + (emotion === "dizzy" ? Math.sin(t * 6) * 0.2 : 0) + (emotion === "drowsy" ? Math.sin(t * 0.5) * 0.1 : 0), 6, dt);

      // Organic drift on top of the physics so it never sits perfectly still.
      const driftAmp = m.behaviour === "sleep" ? 3 : reduce ? 2 : 6;
      const dx = Math.sin(t * 0.73) * driftAmp + Math.sin(t * 1.91 + 1.3) * driftAmp * 0.4;
      const shake = face.anger > 0.3 && !reduce ? Math.sin(t * 61) * 2.2 * face.anger : 0;
      const dy = Math.cos(t * 0.61) * driftAmp + Math.sin(t * 1.37 + 0.4) * driftAmp * 0.5 - Math.sin(m.hop * Math.PI) * 22 + face.sad * 6;
      // ── Liquid and popping ──
      const R = s * 0.586; // body radius in px
      if (prevP.x || prevP.y) {
        mv.x = approach(mv.x, (p.x - prevP.x) / Math.max(dt, 0.001), 14, dt);
        mv.y = approach(mv.y, (p.y - prevP.y) / Math.max(dt, 0.001), 14, dt);
      }
      prevP.x = p.x; prevP.y = p.y;
      const mspeed = Math.hypot(mv.x, mv.y);
      liquid = approach(liquid, popAt || reduce ? 0 : clamp((mspeed - 380) / 900, 0, 1), mspeed > 380 ? 7 : 2.2, dt);
      let popRing = -1;
      if (popAt) {
        const age = (now - popAt) / 1000;
        // Burst (body vanishes), scatter under gravity, then the drops are pulled home and it reforms.
        bodyS = age < 0.1 ? 1 - age / 0.1 : age < 0.8 ? 0 : clamp((age - 0.8) / 0.75, 0, 1) ** 2 * (3 - 2 * clamp((age - 0.8) / 0.75, 0, 1));
        popRing = age < 0.55 ? age / 0.55 : -1;
        for (const d of drops) {
          if (age < 0.8) {
            d.vy += 9 * R * dt; // gravity
            const drag = Math.exp(-1.6 * dt);
            d.vx *= drag; d.vy *= drag;
          } else {
            const k = 34, c = 7.5;
            d.vx += ((p.x - d.x) * k - d.vx * c) * dt;
            d.vy += ((p.y - d.y) * k - d.vy * c) * dt;
            d.r = d.r0 * (1 - bodyS);
          }
          d.x += d.vx * dt; d.y += d.vy * dt;
        }
        if (age > 1.7) {
          popAt = 0; bodyS = 1;
          for (const d of drops) { d.r = 0; d.x = p.x; d.y = p.y; d.vx = d.vy = 0; }
          m.reaction = { emotion: Math.random() < 0.5 ? "dizzy" : "happy", until: now + 1800 };
          impact = 1;
        }
      } else {
        // A chain of droplets on springs: each chases the one ahead, so fast motion leaves a liquid tail.
        const sizes = [0.56, 0.46, 0.37, 0.28];
        for (let i = 0; i < drops.length; i++) {
          const d = drops[i];
          if (i >= sizes.length || liquid < 0.02) { d.x = p.x; d.y = p.y; d.vx = mv.x; d.vy = mv.y; d.r = 0; continue; }
          const lead = i === 0 ? p : drops[i - 1];
          // Spring to the drop ahead, internal damping, and drag through the air: the drag is what
          // makes each drop lag behind at speed (lag ≈ drag × speed / k), and it jiggles when you stop.
          const k = 420 - i * 60, cRel = 7, drag = 11;
          const lvx = i === 0 ? mv.x : drops[i - 1].vx, lvy = i === 0 ? mv.y : drops[i - 1].vy;
          d.vx += ((lead.x - d.x) * k - (d.vx - lvx) * cRel - d.vx * drag) * dt;
          d.vy += ((lead.y - d.y) * k - (d.vy - lvy) * cRel - d.vy * drag) * dt;
          d.x += d.vx * dt; d.y += d.vy * dt;
          d.r = sizes[i] * liquid;
        }
      }
      const box = s * (popAt ? 3.6 : 2.2);
      const view = box / 2 / R;
      for (let i = 0; i < drops.length; i++) {
        const d = drops[i];
        let dx = (d.x - p.x) / R, dy = -(d.y - p.y) / R;
        // Droplets can't leave the drawing area: they bounce off its rim.
        const lim = view - d.r - 0.05;
        const len = Math.hypot(dx, dy);
        if (len > lim && len > 0) {
          dx *= lim / len; dy *= lim / len;
          d.x = p.x + dx * R; d.y = p.y - dy * R;
          d.vx *= -0.3; d.vy *= -0.3;
        }
        dropBuf[i * 3] = dx; dropBuf[i * 3 + 1] = dy; dropBuf[i * 3 + 2] = d.r;
      }
      el.style.transform = `translate3d(${(p.x + dx + shake - box / 2).toFixed(1)}px, ${(p.y + dy - box / 2).toFixed(1)}px, 0)`;
      el.style.width = el.style.height = `${box}px`;
      if ((m.behaviour === "sleep") !== wasAsleep) { wasAsleep = m.behaviour === "sleep"; companion.setSleeping(wasAsleep); }
      el.dataset.emotion = emotion;
      el.dataset.behaviour = m.behaviour;

      const lookOut: OrbLook = {
        time: t, sx: face.sx, sy: face.sy, wobble: face.wobble, tilt: face.tilt,
        lookX: look.x, lookY: look.y, openL: face.open * (emotion === "confused" ? 0.8 : 1), openR: face.open,
        smile: face.smile, eyeScale: face.eye, skew: face.skew, mouth: face.mouth,
        energy: face.energy, bright: face.bright, colors,
        blush: face.blush, anger: face.anger, sad: face.sad, love: face.love, curve: face.curve, mouthShow: face.show,
        tear: face.tear, pointDir: face.pointDir, pointAmt: face.pointAmt,
        lid: face.lid, smirk: face.smirk, dizzy: face.dizzy, agent: face.agent, wink: face.wink, glasses: face.glasses, cap: face.cap, squeeze: face.squeeze,
        bodyS, popRing, view, drops: dropBuf,
      };
      if (renderer?.ok) { renderer.resize(box, ratio); renderer.draw(lookOut); }
      else {
        el.style.setProperty("--orb-a", `rgb(${colors[0].map((c) => Math.round(c * 255)).join(",")})`);
        el.style.setProperty("--orb-b", `rgb(${colors[1].map((c) => Math.round(c * 255)).join(",")})`);
        el.style.setProperty("--orb-open", face.open.toFixed(2));
      }

      // Remember where it is (across reloads and pages), a few times a second at most.
      if (now - saveTimer > 1500 && !savedRef.current!.pinned) {
        saveTimer = now;
        const sv = savedRef.current!;
        save({ ...sv, fx: p.x / W(), fy: p.y / H() });
      }
      setSideOnce(p.x > W() / 2 ? "left" : "right");
      setLabelOnce(emotion);
      frame = requestAnimationFrame(loop);
    }
    let sideNow = "";
    const setSideOnce = (sd: "left" | "right") => { if (sd !== sideNow) { sideNow = sd; setSide(sd); } };
    let labelNow = "";
    const setLabelOnce = (e: string) => { if (e !== labelNow) { labelNow = e; setLabel(e); } };
    frame = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(frame);
      pointing?.el.classList.remove("sk-companion-pointed");
      companion.setSleeping(false);
      unsub();
      window.removeEventListener("pointermove", onPointer);
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onVisible);
      hitEl.removeEventListener("dblclick", onPop);
      hitEl.removeEventListener("pointerdown", onGrab);
      hitEl.removeEventListener("pointerup", onRelease);
      hitEl.removeEventListener("pointercancel", onRelease);
      renderer?.dispose();
    };
  }, [saved?.dismissed, saved === null, update]); // eslint-disable-line react-hooks/exhaustive-deps

  // Replies appear word by word while the orb "talks".
  useEffect(() => {
    if (!bubble || bubble.shown >= bubble.text.length) {
      if (bubble && companion.get().ai === "speaking") companion.setAi("idle");
      return;
    }
    if (companion.get().ai !== "speaking") companion.setAi("speaking");
    const id = setTimeout(() => setBubble((b) => b && { ...b, shown: Math.min(b.text.length, b.shown + 2) }), 28);
    return () => clearTimeout(id);
  }, [bubble]);
  useEffect(() => {
    if (!bubble || bubble.shown < bubble.text.length) return;
    const id = setTimeout(() => setBubble(null), Math.min(20000, 5000 + bubble.text.length * 45));
    return () => clearTimeout(id);
  }, [bubble]);

  const ask = useCallback(async (question: string) => {
    setAsking(false);
    setMenu(false);
    companion.setAi("thinking");
    try {
      const res = await fetch("/api/companion", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, page: readPage() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "I couldn't reach my brain just now.");
      companion.setMood(data.mood);
      companion.pulse("done");
      setBubble({ text: String(data.text || "…"), shown: 0 });
    } catch (e) {
      companion.setAi("error");
      companion.pulse("error");
      setBubble({ text: e instanceof Error ? e.message : "Something went wrong.", shown: 0 });
      setTimeout(() => { if (companion.get().ai === "error") companion.setAi("idle"); }, 3000);
    }
  }, []);

  // Switch modes: it flies to the switch, points at it, and flips it. From other pages it takes you home first.
  const goMode = useCallback((to: "chat" | "agent") => {
    setMenu(false);
    const sw = document.querySelector<HTMLButtonElement>(`[data-companion-target="mode-${to}"]`);
    if (sw && !sw.disabled) {
      companion.point(sw, to === "agent" ? "Agent mode: I'll drive a real browser for you." : "Back to chatting!", () => sw.click());
      return;
    }
    if (!sw) {
      try { if (to === "agent") sessionStorage.setItem("senko.wantAgent", "1"); } catch { /* private mode */ }
      router.push("/");
    } else {
      setBubble({ text: "I'll switch once I'm done with this one.", shown: 0 });
    }
  }, [router]);

  if (!saved) return null;
  if (saved.dismissed) {
    return (
      <button type="button" className="sk-companion-summon" onClick={() => { update({ dismissed: false }); }} aria-label="Summon the companion">
        <span aria-hidden="true" />
      </button>
    );
  }

  return (
    <div ref={host} className="sk-companion" data-side={side} role="region" aria-label={`Senko companion, ${label}`}>
      <canvas ref={canvas} className="sk-companion-body" aria-hidden="true" />
      <div ref={hit} className="sk-companion-hit" title="Drag me, pet me, double-click to pop me, or click for options" aria-hidden="true" />
      <div className="sk-companion-css" aria-hidden="true"><i /><i /></div>
      {bubble && (
        <div className="sk-companion-bubble" role="status" aria-live="polite">
          {bubble.text.slice(0, bubble.shown)}
          <button type="button" className="sk-companion-x" onClick={() => setBubble(null)} aria-label="Close message">×</button>
        </div>
      )}
      {menu && !asking && (
        <div className="sk-companion-menu" role="menu" aria-label="Companion options" onKeyDown={(e) => { if (e.key === "Escape") setMenu(false); }}>
          <button role="menuitem" type="button" onClick={() => setAsking(true)} autoFocus>Ask me about this page</button>
          <button role="menuitem" type="button" onClick={() => goMode(mode === "agent" ? "chat" : "agent")}>
            {mode === "agent" ? "Back to Chat mode" : "Take me to Agent mode"}
          </button>
          <button role="menuitem" type="button" onClick={() => { update({ pinned: !saved.pinned }); setMenu(false); }}>
            {saved.pinned ? "Roam freely" : "Stay here"}
          </button>
          <button role="menuitem" type="button" onClick={() => { update({ muted: !saved.muted }); setMenu(false); }}>
            {saved.muted ? "Unmute sounds" : "Mute sounds"}
          </button>
          <button role="menuitem" type="button" onClick={() => { setMenu(false); update({ dismissed: true }); }}>Dismiss</button>
        </div>
      )}
      {asking && (
        <form className="sk-companion-ask" onSubmit={(e) => {
          e.preventDefault();
          const q = new FormData(e.currentTarget).get("q")?.toString().trim();
          if (q) void ask(q);
        }}>
          <input name="q" autoFocus placeholder="Ask about this page…" aria-label="Ask the companion" maxLength={400}
            onKeyDown={(e) => { if (e.key === "Escape") setAsking(false); }}
            onInput={() => companion.typing()} />
        </form>
      )}
    </div>
  );
}

/** What the companion may know about the page: visible headings and text, never form values. */
function readPage() {
  const main = document.querySelector("main") || document.body;
  const headings = [...main.querySelectorAll("h1,h2,h3")].map((h) => h.textContent?.trim()).filter(Boolean).slice(0, 12);
  const text = [...main.querySelectorAll("p,li,[data-companion-message]")]
    .filter((n) => { const r = n.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && !n.closest("input,textarea,[contenteditable=true],.sk-companion"); })
    .map((n) => n.textContent?.trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 2500);
  return { path: location.pathname, title: document.title, headings, text, selection: getSelection()?.toString().slice(0, 600) || "" };
}

let ctx: AudioContext | null = null;
/** A tiny, soft chirp for direct interactions only. */
function chirp(s: Saved, from: number, to: number) {
  if (s.muted) return;
  try {
    ctx ??= new AudioContext();
    const o = ctx.createOscillator(), g = ctx.createGain();
    const now = ctx.currentTime;
    o.type = "sine";
    o.frequency.setValueAtTime(from, now);
    o.frequency.exponentialRampToValueAtTime(to, now + 0.12);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.045, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    o.connect(g).connect(ctx.destination);
    o.start(now); o.stop(now + 0.25);
  } catch { /* no audio */ }
}
