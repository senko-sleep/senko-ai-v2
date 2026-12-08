"use client";

import { useEffect, useRef } from "react";
import { companion, type CarryJob } from "@/lib/companion/bus";

/**
 * When the agent sends something into the chat, the bubble physically brings it over: it flies to
 * the browser, lifts the picture (or video) off the page, drags it across to the conversation with
 * the card swinging behind it, and the item assembles itself in place out of tiles.
 *
 * Plain DOM in one fixed layer; the real chat item stays hidden until its tiles have landed.
 */
const TILE_COLS = 4, TILE_ROWS = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const center = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

function bubblePos() {
  const r = document.querySelector<HTMLElement>(".sk-companion-hit")?.getBoundingClientRect();
  return r && r.width ? center(r) : null;
}

/** The chat item for a key, once React has rendered it. */
async function findTarget(key: string, ms: number): Promise<HTMLElement | null> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    const el = [...document.querySelectorAll<HTMLElement>("[data-carry-key]")].find((e) => e.dataset.carryKey === key);
    if (el) return el;
    await sleep(60);
  }
  return null;
}

/** Wait until the bubble is near a point (or give up after a while). */
async function arrive(x: number, y: number, ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    const b = bubblePos();
    if (b && Math.hypot(b.x - x, b.y - y) < 26) return;
    await sleep(40);
  }
}

function card(job: CarryJob, i: number): HTMLDivElement {
  const el = document.createElement("div");
  el.className = `sk-carry-card${job.kind === "video" ? " is-video" : ""}`;
  if (job.src) el.style.backgroundImage = `url("${job.src.replace(/"/g, "%22")}")`;
  el.style.setProperty("--i", String(i));
  if (job.kind === "video") el.innerHTML = `<span class="sk-carry-play" aria-hidden="true"></span>`;
  return el;
}

export default function CarryLayer() {
  const layer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = layer.current;
    if (!root) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let queue: Promise<void> = Promise.resolve();
    let alive = true;

    const carry = async (jobs: CarryJob[]) => {
      // Find (and hide) where each item will land, as soon as the chat renders it.
      const targets = jobs.map((j) => findTarget(j.key, 4000).then((el) => { el?.classList.add("sk-carry-wait"); return el; }));
      const reveal = async () => { for (const t of await Promise.all(targets)) t?.classList.remove("sk-carry-wait"); };
      if (reduce || !bubblePos()) { await reveal(); return; }

      // 1. Over to the browser, where the thing is.
      const panel = document.querySelector<HTMLElement>(".sk-browser-panel")?.getBoundingClientRect();
      const from = panel && panel.width > 80 && panel.height > 80
        ? { x: panel.left + panel.width / 2, y: panel.top + Math.min(panel.height * 0.42, 320) }
        : bubblePos()!;
      companion.holdAt(from.x, from.y - 30);
      companion.emote("focused", 1600);
      await arrive(from.x, from.y - 30, 1300);
      if (!alive) return;

      // 2. Lift it off the page: the cards pop up under the bubble, a little stack if several.
      const cards = jobs.slice(0, 6).map((j, i) => {
        const el = card(j, i);
        root.appendChild(el);
        return { el, x: from.x, y: from.y + 30, vx: 0, vy: 0, job: j };
      });
      const place = (c: (typeof cards)[number], i: number, rot: number) => {
        c.el.style.transform = `translate3d(${(c.x - 55).toFixed(1)}px, ${(c.y - 40).toFixed(1)}px, 0) rotate(${(rot + (i - (cards.length - 1) / 2) * 5).toFixed(2)}deg)`;
      };
      cards.forEach((c, i) => place(c, i, 0));
      requestAnimationFrame(() => cards.forEach((c) => c.el.classList.add("is-lifted")));
      companion.emote("excited", 900);
      await sleep(380);

      // 3. Drag it across: the bubble follows an arc to the chat, the cards swing on a spring behind it.
      const first = await Promise.race([targets[0], sleep(1500).then(() => null)]);
      first?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      const to = first ? center(first.getBoundingClientRect()) : { x: innerWidth * 0.3, y: innerHeight * 0.55 };
      const dur = Math.min(1700, 700 + Math.hypot(to.x - from.x, to.y - from.y) * 0.9);
      const lift = Math.min(220, Math.abs(to.x - from.x) * 0.35 + 60);
      const t0 = performance.now();
      let last = t0;
      await new Promise<void>((done) => {
        const step = (now: number) => {
          if (!alive) return done();
          const k = Math.min(1, (now - t0) / dur);
          const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
          const live = first ? center(first.getBoundingClientRect()) : to; // the chat may scroll meanwhile
          const hx = from.x + (live.x - from.x) * e, hy = from.y - 30 + (live.y - 60 - from.y + 30) * e - Math.sin(Math.PI * e) * lift;
          companion.holdAt(hx, hy);
          const dt = Math.min(0.05, (now - last) / 1000);
          last = now;
          const b = bubblePos() || { x: hx, y: hy };
          cards.forEach((c, i) => {
            // Hanging from the bubble on a springy string, each a bit further behind.
            const ax = (b.x - c.x) * (60 - i * 6) - c.vx * 9, ay = (b.y + 58 + i * 4 - c.y) * (60 - i * 6) - c.vy * 9 + 120;
            c.vx += ax * dt; c.vy += ay * dt;
            c.x += c.vx * dt; c.y += c.vy * dt;
            place(c, i, Math.max(-24, Math.min(24, -c.vx * 0.03)));
          });
          if (k < 1) requestAnimationFrame(step);
          else done();
        };
        requestAnimationFrame(step);
      });

      // 4. Set it down: each card breaks into tiles that fly into the item's place and assemble.
      const els = await Promise.all(targets);
      await Promise.all(cards.map(async (c, i) => {
        const target = els[jobs.indexOf(c.job)];
        const r = target?.getBoundingClientRect();
        c.el.classList.add("is-dropping");
        if (!target || !r || !r.width) { await sleep(260); c.el.remove(); return; }
        await sleep(i * 120);
        const tiles: HTMLDivElement[] = [];
        const tw = r.width / TILE_COLS, th = r.height / TILE_ROWS;
        for (let row = 0; row < TILE_ROWS; row++) for (let col = 0; col < TILE_COLS; col++) {
          const t = document.createElement("div");
          t.className = "sk-carry-tile";
          if (c.job.src) {
            t.style.backgroundImage = `url("${c.job.src.replace(/"/g, "%22")}")`;
            t.style.backgroundSize = `${r.width}px ${r.height}px`;
            t.style.backgroundPosition = `${-col * tw}px ${-row * th}px`;
          } else t.classList.add("is-blank");
          t.style.width = `${tw + 0.5}px`; t.style.height = `${th + 0.5}px`;
          // Start: scattered around where the card was.
          const sx = c.x - 55 + (Math.random() - 0.5) * 120, sy = c.y - 40 + (Math.random() - 0.5) * 90;
          t.style.transform = `translate3d(${sx}px, ${sy}px, 0) rotate(${(Math.random() - 0.5) * 90}deg) scale(0.4)`;
          t.style.opacity = "0";
          root.appendChild(t);
          tiles.push(t);
          const delay = (row * TILE_COLS + col) * 22 + Math.random() * 40;
          setTimeout(() => {
            t.style.opacity = "1";
            t.style.transform = `translate3d(${r.left + col * tw}px, ${r.top + row * th}px, 0) rotate(0deg) scale(1)`;
          }, 30 + delay);
        }
        c.el.remove();
        await sleep(30 + TILE_COLS * TILE_ROWS * 22 + 40 + 520);
        target.classList.remove("sk-carry-wait");
        target.classList.add("sk-carry-landed");
        setTimeout(() => target.classList.remove("sk-carry-landed"), 1200);
        for (const t of tiles) t.style.opacity = "0";
        await sleep(220);
        for (const t of tiles) t.remove();
      }));
      await reveal();
      companion.holdAt(null);
      companion.emote("happy", 1800);
    };

    const off = companion.onCarry((jobs) => {
      queue = queue.then(() => carry(jobs)).catch(() => { companion.holdAt(null); });
    });
    return () => { alive = false; off(); companion.holdAt(null); };
  }, []);

  return <div ref={layer} className="sk-carry-layer" aria-hidden="true" />;
}
