// Persistent browser sessions: one isolated browser context per chat.
//
// - Stays open between messages (tabs, page, video, cookies, logins all stay alive).
// - State (cookies/localStorage, tab URLs, scroll position, video time) is saved to the
//   database so a server restart or memory eviction can restore it.
// - Broadcasts live-view frames, cursor moves, steps and logs to subscribers.
// - The only automatic shutdowns are real resource limits (MAX_LIVE_SESSIONS / low memory);
//   evicted sessions are saved first and restore when you come back, and the UI is told why.
import type { Browser, BrowserContext, CDPSession, Cookie, Frame, Page } from "playwright";
import { randomUUID } from "node:crypto";
import { clearanceCookies, loadClearance, rememberClearance } from "./clearance-jar";
import { SCREEN, browserMode, browserProxy, freeMemoryMB, getBrowser, isHeaded, isLowMemoryHost, restartBrowser } from "./browser";
import { TimeoutError, orTimeout, withTimeout } from "./timeouts";
import { isAdHost, isPrivateUrl } from "./safety";
import { json, newId, q, q1, toBuffer } from "@/lib/server/db";
import { INPUT_PROTOCOL_VERSION, type BrowserInput } from "@/lib/live-input";
import { createFramePublisher } from "./frame-publisher";
import { ANNOTATE_SCRIPT, type Annotation } from "./annotations";

export type SessionStatus = "active" | "restoring" | "suspended" | "closed";

export interface TabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface VerificationState {
  active: boolean;
  provider: string;
  host: string;
  summary: string;
}

export type BusEvent =
  | { type: "reset"; epoch?: number }
  | { type: "status"; status: SessionStatus; tabs: TabInfo[]; takeover: boolean; live: LiveInfo; running: boolean; control: number; epoch: number; sessionId: string; verification?: VerificationState | null; browserDisconnected?: boolean }
  | { type: "frame"; data: string; width: number; height: number; epoch?: number; capturedAt?: number }
  | { type: "cursor"; x: number; y: number; kind: "move" | "click"; box?: { x: number; y: number; w: number; h: number } | null; width: number; height: number; ms?: number }
  | { type: "log"; text: string; level: "info" | "warn" | "error"; at: number }
  | { type: "plan"; steps: string[] }
  | { type: "step"; id: number; label: string; status: "running" | "done" | "error"; detail?: string; url?: string; at: number; shotId?: string }
  | { type: "shot"; id: string; label: string; at: number }
  /** Sound from the active tab: Opus/WebM chunks of the playing media element (seq 0 starts a stream). */
  | { type: "audio"; id: string; seq?: number; data?: string; end?: boolean }
  /** The CSS cursor the page shows under your mouse (hand over links, I-beam over text). */
  | { type: "pointer"; cursor: string }
  /** Real loading state of the active tab. "empty" = it finished loading with nothing to show. */
  | { type: "nav"; state: NavState; url: string; error?: string }
  /** What is on screen right now, sent only while annotations are on. */
  | { type: "annotations"; items: Annotation[]; width: number; height: number; scrollY: number; epoch: number }
  /** The agent is reading the page. */
  | { type: "inspect"; on: boolean }
  /** The page really scrolled to this position (0 to 1 of its scrollable height). */
  | { type: "scroll"; position: number; visible: number };

export type NavState = "loading" | "painted" | "failed" | "blank" | "empty";

type AudioMessage = { id: string; seq?: number; data?: string; end?: boolean };

export interface LiveInfo {
  inputProtocol: number;
  /** "vnc" when a VNC stream of the real screen is available, else screenshot streaming. */
  mode: "vnc" | "screencast";
  audio: boolean;
  headed: boolean;
  browser?: string;
}

interface SavedTab {
  url: string;
  title: string;
  scrollY?: number;
  videoTime?: number;
}

interface SavedSession {
  storage?: unknown;
  tabs?: SavedTab[];
  activeIndex?: number;
  browserbaseSessionId?: string;
  browserContextId?: string;
}

async function browserContextId(context: BrowserContext): Promise<string | undefined> {
  const page = context.pages().find(p => !p.isClosed());
  if (!page) return;
  const cdp = await context.newCDPSession(page);
  try {
    return (await cdp.send("Target.getTargetInfo")).targetInfo.browserContextId;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

// Managed browser plans often cap concurrent sessions. Keep one live chat session
// by default when any cloud provider is configured; paid users can raise the limit.
const HAS_MANAGED_BROWSER = !!(process.env.BROWSERBASE_API_KEY || process.env.BROWSERLESS_TOKEN || process.env.STEEL_API_KEY);
/** Longest a restored session waits for its active tab before the task starts anyway. */
const RESTORE_WAIT_MS = 3000;
const MAX_LIVE = Math.max(1, Number(process.env.MAX_LIVE_SESSIONS || (HAS_MANAGED_BROWSER || isLowMemoryHost() ? 1 : 3)));
const LOW_MEMORY_MB = Number(process.env.LOW_MEMORY_MB || (isLowMemoryHost() ? 80 : 250));
// A ceiling, not a timer that delays every captured frame. Viewers advertise their
// display rate; Chrome remains change-driven. Small hosts retain a conservative cap.
// The small-host limits only matter when Chromium encodes frames on THIS machine. A cloud
// browser (Browserbase/Steel/Browserless) encodes them itself; this server just relays them.
const LOCAL_CHANNELS = new Set(["custom", "chrome", "msedge", "chromium", "chromium-headless-shell"]);
const encodesHere = () => { const c = browserMode()?.channel; return !c || LOCAL_CHANNELS.has(c); };
const smallHost = () => isLowMemoryHost() && encodesHere();
const FPS_CAP = () => Math.min(240, Math.max(1, Number(process.env.LIVE_FPS) || (smallHost() ? 30 : 60)));
// Text needs a clean JPEG: 60 smeared small code / UI text into blocks.
const QUALITY = () => Math.min(95, Math.max(20, Number(process.env.LIVE_QUALITY || (smallHost() ? 55 : 68))));
// Live view size relative to the real screen. Smaller frames encode much faster on weak CPUs.
const SCALE = () => Math.min(1, Math.max(0.3, Number(process.env.LIVE_SCALE || (smallHost() ? 0.75 : 1))));
const CAST_IDLE_GRACE_MS = 5000;
/** A new document's frames are held until it paints, so viewers keep the last real picture. */
const PAINT_GATE_MS = 2500;
/** Chrome sends no frame for a page that isn't changing, so a late viewer gets one on request. */
const FIRST_FRAME_MS = 900;
const CAST_RETRY_MS = [250, 750, 1500];
const ANNOTATE_INTERVAL_MS = 180;
const MAX_ANNOTATIONS = 90;
// Each tab is a renderer process. Past this many, the least recently used background tab closes.
const MAX_TABS = () => Math.max(2, Number(process.env.MAX_TABS_PER_SESSION || (isLowMemoryHost() ? 4 : 8)));
// The active tab is probed this often; this many failed probes in a row means it is frozen.
const HEALTH_INTERVAL_MS = () => Math.max(2000, Number(process.env.BROWSER_HEALTH_INTERVAL_MS || 10_000));
const HEALTH_PROBE_MS = 5000;
const HEALTH_STRIKES = 3;
// One input event (click, key, scroll) that takes longer than this means the tab's input
// pipeline is stuck, even if its scripts still run. The tab is replaced so the queue moves on.
const INPUT_STALL_MS = () => Math.max(3000, Number(process.env.BROWSER_INPUT_STALL_MS || 15_000));
/** Clearance / anti-abuse cookies in a saved storage state (see clearance-jar.ts). */
export function extractTrustCookies(storage: unknown): Cookie[] {
  return clearanceCookies((storage as { cookies?: Cookie[] } | null)?.cookies);
}

export function liveInfo(): LiveInfo {
  const m = browserMode();
  return {
    inputProtocol: INPUT_PROTOCOL_VERSION,
    mode: process.env.VNC_PORT && isHeaded() ? "vnc" : "screencast",
    audio: !!process.env.AUDIO_SOURCE && isHeaded(),
    headed: !!m?.headed,
    browser: m?.channel,
  };
}

// Keep links in the current tab so agent clicks don't spawn unintended pop-ups.
const INIT_SCRIPT = () => {
  document.addEventListener(
    "click",
    (e) => {
      const a = (e.target as HTMLElement | null)?.closest?.("a[target]");
      if (a && a.getAttribute("target") !== "_self") a.setAttribute("target", "_self");
    },
    true
  );
};

// Runs in every frame: records the sound of the playing, audible media element as
// Opus/WebM and hands it to the server (__senkoAudio), which forwards the active tab's
// sound to viewers. A headless browser has no speakers, so this is how video sound
// reaches you. Cross-origin media without CORS can't be captured (browser rule).
const AUDIO_SCRIPT = () => {
  type Rec = { el: HTMLMediaElement; rec: MediaRecorder; id: string };
  const w = window as unknown as { __senkoAudioHooked?: boolean; __senkoAudio?: (m: unknown) => void; __senkoAudioRestart?: () => void };
  if (w.__senkoAudioHooked || typeof MediaRecorder === "undefined") return;
  w.__senkoAudioHooked = true;
  const MIME = "audio/webm;codecs=opus";
  let current: Rec | null = null;
  const send = (m: unknown) => { try { void w.__senkoAudio?.(m); } catch { /* binding not ready */ } };
  const stop = () => {
    const c = current;
    if (!c) return;
    current = null;
    try { if (c.rec.state !== "inactive") c.rec.stop(); } catch { /* already stopped */ }
    send({ id: c.id, end: true });
  };
  const audible = (el: HTMLMediaElement) => !el.paused && !el.muted && el.volume > 0;
  const start = (el: HTMLMediaElement) => {
    if (current?.el === el || !audible(el) || !MediaRecorder.isTypeSupported(MIME)) return;
    let stream: MediaStream;
    try {
      stream = (el as HTMLMediaElement & { captureStream(): MediaStream }).captureStream();
    } catch {
      return; // cross-origin media
    }
    const begin = () => {
      const tracks = stream.getAudioTracks();
      if (!tracks.length || current?.el === el) return !!tracks.length;
      stop();
      const rec = new MediaRecorder(new MediaStream(tracks), { mimeType: MIME, audioBitsPerSecond: 128_000 });
      const id = Math.random().toString(36).slice(2, 10);
      let n = 0;
      rec.ondataavailable = async (e) => {
        if (!e.data.size) return;
        const seq = n++;
        const bytes = new Uint8Array(await e.data.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        send({ id, seq, data: btoa(bin) });
      };
      rec.start(100);
      current = { el, rec, id };
      return true;
    };
    if (!begin()) stream.addEventListener("addtrack", () => void begin(), { once: true });
  };
  w.__senkoAudioRestart = () => {
    const el = current?.el;
    if (el) { stop(); start(el); }
  };
  const media = (e: Event) => (e.target instanceof HTMLMediaElement ? e.target : null);
  document.addEventListener("playing", (e) => { const el = media(e); if (el) start(el); }, true);
  document.addEventListener("volumechange", (e) => {
    const el = media(e);
    if (!el) return;
    if (audible(el)) start(el);
    else if (current?.el === el) stop();
  }, true);
  for (const type of ["pause", "ended", "emptied"]) {
    document.addEventListener(type, (e) => { if (current && media(e) === current.el) stop(); }, true);
  }
};

// Runs in every frame: reports the page's cursor under the mouse, so the live view can
// show the same pointer a local browser would.
const POINTER_SCRIPT = () => {
  const w = window as unknown as { __senkoPointerHooked?: boolean; __senkoCursor?: (c: string) => void };
  if (w.__senkoPointerHooked) return;
  w.__senkoPointerHooked = true;
  let last = "";
  document.addEventListener("mousemove", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    let c = getComputedStyle(el).cursor.split(",").pop()!.trim();
    if (c === "auto") {
      const editable = el.closest("input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]):not([type=range]),textarea,[contenteditable=''],[contenteditable=true]");
      c = editable ? "text" : "default";
    }
    if (c !== last) {
      last = c;
      try { void w.__senkoCursor?.(c); } catch { /* binding not ready */ }
    }
  }, { capture: true, passive: true });
};

// Chrome draws a <select>'s option list as a separate popup window, which the live view's
// screencast never shows: you clicked a dropdown, saw nothing, and the invisible list ate your
// next click. Here a dropdown opens as an in-page list instead (visible in the stream), and
// picking from it sets the value and fires input/change like a real choice.
const SELECT_SCRIPT = () => {
  const w = window as unknown as { __senkoSelectHooked?: boolean };
  if (w.__senkoSelectHooked) return;
  w.__senkoSelectHooked = true;
  let panel: HTMLDivElement | null = null;
  let owner: HTMLSelectElement | null = null;
  const close = () => {
    panel?.remove();
    panel = null;
    owner = null;
  };
  const choose = (s: HTMLSelectElement, i: number) => {
    if (s.selectedIndex !== i) {
      s.selectedIndex = i;
      s.dispatchEvent(new Event("input", { bubbles: true }));
      s.dispatchEvent(new Event("change", { bubbles: true }));
    }
    close();
    s.focus();
  };
  const open = (s: HTMLSelectElement) => {
    close();
    owner = s;
    const r = s.getBoundingClientRect();
    const p = document.createElement("div");
    p.setAttribute("data-senko-select", "");
    const below = innerHeight - r.bottom;
    const maxH = Math.max(120, Math.min(320, Math.max(below, r.top) - 8));
    p.style.cssText = `position:fixed;z-index:2147483647;left:${Math.max(0, r.left)}px;min-width:${Math.max(r.width, 120)}px;max-height:${maxH}px;overflow:auto;background:#fff;color:#111;border:1px solid #888;border-radius:4px;box-shadow:0 6px 20px rgba(0,0,0,.25);font:14px system-ui,sans-serif;padding:2px 0;` +
      (below >= Math.min(maxH, 160) || below >= r.top ? `top:${r.bottom + 2}px;` : `bottom:${innerHeight - r.top + 2}px;`);
    Array.from(s.options).forEach((o, i) => {
      const item = document.createElement("div");
      item.textContent = o.label || o.text;
      const parent = o.parentElement;
      const indent = parent && parent.tagName === "OPTGROUP" ? 18 : 10;
      item.style.cssText = `padding:5px ${indent}px;white-space:nowrap;cursor:default;${o.disabled ? "color:#999;" : ""}${i === s.selectedIndex ? "background:#1a73e8;color:#fff;" : ""}`;
      if (!o.disabled) {
        item.addEventListener("mouseenter", () => { if (i !== s.selectedIndex) item.style.background = "#e8f0fe"; });
        item.addEventListener("mouseleave", () => { if (i !== s.selectedIndex) item.style.background = ""; });
        item.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); choose(s, i); }, true);
      }
      p.appendChild(item);
    });
    document.documentElement.appendChild(p);
    const sel = p.children[s.selectedIndex] as HTMLElement | undefined;
    sel?.scrollIntoView({ block: "nearest" });
    panel = p;
  };
  document.addEventListener("mousedown", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (panel && t && panel.contains(t)) return;
    const s = t?.closest("select") as HTMLSelectElement | null;
    if (s && !s.multiple && s.size <= 1 && !s.disabled && e.button === 0) {
      e.preventDefault(); // no native (invisible) popup
      s.focus();
      if (owner === s) close();
      else open(s);
      return;
    }
    close();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (!panel || !owner) return;
    if (e.key === "Escape" || e.key === "Tab") close();
    else if (e.key === "Enter") { e.preventDefault(); choose(owner, owner.selectedIndex); }
  }, true);
  addEventListener("scroll", (e) => { if (panel && !(e.target instanceof Node && panel.contains(e.target))) close(); }, true);
  addEventListener("resize", close);
};

export class BrowserSession {
  readonly sessionId = randomUUID();
  readonly chatId: string;
  readonly ownerId: string;
  status: SessionStatus = "restoring";
  context!: BrowserContext;
  pages: Page[] = [];
  activeIndex = 0;
  // An idle browser belongs to the user, including restored sessions.
  takeover = true;
  running = false;
  browserDisconnected = false;
  verification: VerificationState | null = null;
  private agentLease: AbortSignal | null = null;
  viewEpoch = 0;
  lastUsed = Date.now();
  private subs = new Set<(e: BusEvent) => void>();
  private viewerRates = new Map<(e: BusEvent) => void, number>();
  private cdp: CDPSession | null = null;
  private castPage: Page | null = null;
  private publisher: ReturnType<typeof createFramePublisher<Extract<BusEvent, { type: "frame" }>>> | null = null;
  private castGeneration = 0;
  private castTask: Promise<void> = Promise.resolve();
  private castIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastFrame: { data: string; width: number; height: number; epoch?: number } | null = null;
  private lastCursor: Extract<BusEvent, { type: "cursor" }> | null = null;
  /** Tabs the session itself is opening right now (several can open at once); any other new tab is a pop-up. */
  private expectingTab = 0;
  private saveTimer: ReturnType<typeof setInterval> | null = null;
  private logs: Extract<BusEvent, { type: "log" }>[] = [];
  private inputTask: Promise<void> = Promise.resolve();
  private queuedInputs = 0;
  private controlGeneration = 0;
  private browserbaseSessionId?: string;
  private savedContextId?: string;
  get controlVersion() { return this.controlGeneration; }
  private heldButtons = new Map<"left" | "right" | "middle", Page>();
  private browser: Browser | null = null;
  private onBrowserGone: (() => void) | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private healthStrikes = 0;
  private healthChecking = false;
  /** Last known tab titles, used when a tab is too busy to answer. */
  private titles = new WeakMap<Page, string>();
  /** When each tab was last in front, to pick which background tab to close first. */
  private lastFront = new WeakMap<Page, number>();
  private recovering = new Set<Page>();
  /** Recent input events that timed out, per tab. */
  private inputStalls = new WeakMap<Page, number>();
  /** When each address last had to be recovered (to stop a crash loop). */
  private recoveries = new Map<string, number[]>();
  private persisting: Promise<void> | null = null;
  private persistAgain = false;
  /** Steps/plan of the current or last agent run, replayed to new subscribers. */
  replay: BusEvent[] = [];

  constructor(chatId: string, ownerId: string) {
    this.chatId = chatId;
    this.ownerId = ownerId;
  }

  // ---- lifecycle -------------------------------------------------------------

  async start(saved: SavedSession | null) {
    this.status = saved ? "restoring" : "active";
    this.emitStatus();
    const browser = await getBrowser(saved?.browserbaseSessionId);
    this.browserbaseSessionId = browserMode()?.channel === "Browserbase" ? browserMode()?.sessionId : undefined;
    // One listener per session, removed again when the session ends: the browser is shared
    // by every chat, so leftover listeners would keep every closed session in memory.
    this.browser = browser;
    this.onBrowserGone = () => this.browserLost();
    browser.on("disconnected", this.onBrowserGone);
    let existingContext: BrowserContext | undefined;
    if (saved?.browserContextId && this.browserbaseSessionId && this.browserbaseSessionId === saved.browserbaseSessionId) {
      const contexts = browser.contexts();
      const ids = await Promise.all(contexts.map(context => withTimeout(browserContextId(context), 2000, undefined)));
      existingContext = contexts[ids.indexOf(saved.browserContextId)];
    }
    const headed = isHeaded();
    this.context = existingContext || await browser.newContext({
      viewport: headed ? null : SCREEN,
      locale: "en-US",
      colorScheme: "dark",
      acceptDownloads: false, // never download files
      proxy: browserProxy(),
      storageState: saved?.storage ? (saved.storage as never) : undefined,
    });
    // Every session (new, restored or reattached) gets the human checks you've already passed.
    if (existingContext) {
      // Reattach to the existing cloud Chrome after a Wasmer worker restart.
      // Keep its live tabs instead of replaying stale URLs into a second context.
      for (const page of existingContext.pages()) this.adopt(page);
    }
    // Playwright waits 30s by default; a stuck click/press should fail fast so the agent moves on.
    // Page loads pass their own longer timeouts.
    this.context.setDefaultTimeout(10_000);
    if (existingContext) await this.context.unrouteAll({ behavior: "wait" }).catch(() => {});
    // Independent setup calls go out together: on a cloud browser each one is a network round trip.
    await Promise.all([
      this.seedClearance(),
      this.context.addInitScript(INIT_SCRIPT),
      this.context
        .exposeBinding("__senkoAudio", (source, m: AudioMessage) => this.onAudio(source.page, source.frame, m))
        .catch(() => { /* already exposed on a reattached context */ }),
      this.context.addInitScript(AUDIO_SCRIPT),
      this.context
        .exposeBinding("__senkoCursor", (source, cursor: string) => {
          if (source.page === this.pages[this.activeIndex] && typeof cursor === "string" && cursor.length < 40) this.emit({ type: "pointer", cursor });
        })
        .catch(() => {}),
      this.context.addInitScript(POINTER_SCRIPT),
      this.context.addInitScript(SELECT_SCRIPT),
    ]);
    await this.context.route("**/*", (route) => {
      const req = route.request();
      const rtype = req.resourceType();
      if (rtype === "ping" || rtype === "csp_report") return route.abort("blockedbyclient");
      const url = req.url();
      let host = "";
      try {
        host = new URL(url).hostname;
      } catch {
        /* data: etc */
      }
      if (host && isAdHost(host)) return route.abort("blockedbyclient");
      if (isPrivateUrl(url)) {
        if (req.isNavigationRequest()) this.log(`Blocked private network address ${host}`, "warn");
        return route.abort("blockedbyclient");
      }
      return route.continue();
    });
    this.context.on("page", (p) => void this.onNewPage(p));

    const tabs = saved?.tabs?.filter((t) => t.url && t.url !== "about:blank") || [];
    if (existingContext && this.pages.length) {
      this.activeIndex = Math.min(saved?.activeIndex ?? 0, this.pages.length - 1);
      await this.front(this.pages[this.activeIndex]);
    } else if (tabs.length) {
      this.log(`Restoring ${tabs.length} tab${tabs.length > 1 ? "s" : ""} from the saved session…`);
      // Tabs load side by side in the background, so one slow site can't hold up the task.
      const loads: Promise<void>[] = [];
      for (const t of tabs) {
        const p = await this.newTabInternal();
        loads.push(
          p.goto(t.url, { waitUntil: "domcontentloaded", timeout: 30_000 }).then(
            () =>
              p
                .evaluate(
                  ({ y, v }) => {
                    if (y) window.scrollTo(0, y);
                    const vid = document.querySelector("video");
                    if (vid && v) vid.currentTime = v;
                  },
                  { y: t.scrollY || 0, v: t.videoTime || 0 }
                )
                .then(() => undefined, () => undefined),
            (e) => this.log(`Couldn't reopen ${t.url}: ${String(e).split("\n")[0]}`, "warn")
          )
        );
      }
      this.activeIndex = Math.min(saved?.activeIndex ?? 0, this.pages.length - 1);
      await this.front(this.pages[this.activeIndex]);
      // Give the tab the agent will use a moment to arrive, without waiting on a slow site.
      await withTimeout(loads[this.activeIndex] ?? Promise.resolve(), RESTORE_WAIT_MS, undefined);
    } else {
      await this.newTabInternal();
    }
    if (this.browserbaseSessionId) {
      this.savedContextId = await withTimeout(browserContextId(this.context), 2000, undefined);
    }
    this.status = "active";
    // Saved in the background: reading cookies and storage can take seconds.
    void this.persist().catch(() => {});
    this.saveTimer = setInterval(() => void this.persist().catch(() => {}), 60_000);
    this.saveTimer.unref?.();
    this.healthTimer = setInterval(() => void this.checkHealth(), HEALTH_INTERVAL_MS());
    this.healthTimer.unref?.();
    this.emitStatus();
    if (this.subs.size) await this.startCast();
  }

  /**
   * Put the account's remembered clearance cookies (captchas / human checks already solved on
   * any chat, Google's anti-abuse cookies) into this browser, so a cleared site stays cleared.
   */
  private async seedClearance() {
    const cookies = await loadClearance(this.ownerId).catch(() => [] as Cookie[]);
    if (cookies.length) await this.context.addCookies(cookies).catch(() => {});
  }

  /** The shared browser went away (crashed, restarted, provider timeout). Stop all background work. */
  private browserLost() {
    if (this.status === "closed" || this.status === "suspended") return;
    this.status = "suspended";
    this.browserDisconnected = true;
    this.stopTimers();
    this.detachBrowser();
    this.publisher?.dispose();
    this.publisher = null;
    this.clearGate();
    this.cdp = null;
    this.castPage = null;
    this.emitStatus();
    // Tab URLs are still known locally; cookies keep their last saved copy (see persistOnce()).
    void this.persist().catch(() => {});
  }

  private stopTimers() {
    if (this.saveTimer) clearInterval(this.saveTimer);
    if (this.persistSoon) clearTimeout(this.persistSoon);
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.saveTimer = null;
    this.persistSoon = null;
    this.healthTimer = null;
  }

  private detachBrowser() {
    if (this.browser && this.onBrowserGone) this.browser.off("disconnected", this.onBrowserGone);
    this.onBrowserGone = null;
    this.browser = null;
  }

  /** Bring a tab to the front without ever waiting on a frozen one. */
  private async front(p: Page | undefined) {
    if (p) await withTimeout(p.bringToFront(), 5000, undefined);
  }

  /** Stop background work without touching the browser (the session is being forgotten). */
  release() {
    this.stopTimers();
    this.detachBrowser();
  }

  // ---- health: frozen and crashed tabs -------------------------------------------------

  /** Number of live viewers (someone who could solve a robot check). */
  viewerCount() {
    return this.subs.size;
  }

  /**
   * Does the tab's page still run script? A hung renderer never answers, so only silence (or a
   * crash) counts. An error such as "execution context was destroyed" just means the page is
   * navigating, which is alive.
   */
  async responsive(p: Page, ms = HEALTH_PROBE_MS): Promise<boolean> {
    if (p.isClosed()) return false;
    return withTimeout(
      p.evaluate(() => 1).then(
        () => true,
        (e) => !p.isClosed() && !/crash/i.test(String(e))
      ),
      ms,
      false
    );
  }

  /** Periodic check of the active tab, plus memory upkeep. Read-only unless something is wrong. */
  async checkHealth() {
    if (this.status !== "active" || this.healthChecking) return;
    this.healthChecking = true;
    try {
      const p = this.pages[this.activeIndex];
      if (p && !this.recovering.has(p)) {
        if (await this.responsive(p)) this.healthStrikes = 0;
        else if (++this.healthStrikes >= HEALTH_STRIKES) {
          this.healthStrikes = 0;
          await this.recoverPage(p, "stopped responding");
        }
      }
      // A viewer is watching but the stream died: bring it back.
      if (this.subs.size && !this.cdp && p && !p.isClosed()) void this.startCast().catch(() => {});
      // Low on memory: close the least recently used background tab (one per check).
      if (this.pages.length > 1 && freeMemoryMB() < LOW_MEMORY_MB) {
        await this.closeOldestBackgroundTab("the server is low on memory");
      }
    } finally {
      this.healthChecking = false;
    }
  }

  /**
   * Replace a crashed or frozen tab with a fresh one at the same address and position. Anything
   * still waiting on the old tab fails right away instead of hanging, so a running task moves on.
   * If even a new tab can't be opened, the whole browser is restarted (the session restores).
   */
  async recoverPage(p: Page, why: string) {
    if (this.recovering.has(p) || this.status !== "active" || !this.pages.includes(p)) return;
    this.recovering.add(p);
    try {
      const url = p.url();
      const slot = this.pages.indexOf(p);
      const front = this.pages[this.activeIndex];
      this.log(`A tab${hostOf(url) ? ` (${hostOf(url)})` : ""} ${why}; reopening it.`, "warn");
      const fresh = await withTimeout(this.newTabInternal(), 15_000, null);
      if (!fresh) {
        this.log("The browser itself stopped responding; restarting it. Your tabs will be restored.", "warn");
        await this.restartBrowser(why);
        return;
      }
      await withTimeout(p.close({ runBeforeUnload: false }), 5000, undefined);
      // A tab that won't even close is dropped from the list; the browser reclaims it later.
      const stale = this.pages.indexOf(p);
      if (stale !== -1) this.pages.splice(stale, 1);
      const at = this.pages.indexOf(fresh);
      if (at !== -1 && slot !== -1) {
        this.pages.splice(at, 1);
        this.pages.splice(Math.min(slot, this.pages.length), 0, fresh);
      }
      this.activeIndex = Math.max(0, this.pages.indexOf(front === p || !this.pages.includes(front) ? fresh : front));
      // A page that keeps crashing or freezing the tab isn't reopened again and again.
      const now = Date.now();
      const recent = (this.recoveries.get(url) || []).filter((t) => now - t < 120_000);
      recent.push(now);
      this.recoveries.set(url, recent);
      if (this.recoveries.size > 50) this.recoveries.delete(this.recoveries.keys().next().value as string);
      if (recent.length > 2) {
        this.log(`${hostOf(url) || "That page"} keeps breaking the tab, so it was left closed. Open it again to retry.`, "warn");
      } else if (/^https?:/i.test(url)) {
        void fresh.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e) => this.log(`Couldn't reopen ${url}: ${String(e).split("\n")[0]}`, "warn"));
      }
      if (this.pages[this.activeIndex] === fresh) {
        await withTimeout(fresh.bringToFront(), 5000, undefined);
        this.resetView();
        await this.startCast();
      }
      this.emitStatus();
      this.schedulePersist();
    } finally {
      this.recovering.delete(p);
    }
  }

  /**
   * Replace `p` if the work about to run on it hasn't finished within `ms`. Closing the stuck
   * tab makes every pending call on it fail at once, so nothing waits on it forever.
   * Returns a function that cancels the watch when the work completes.
   */
  watchStall(p: Page | undefined, why: string, ms: number): () => void {
    if (!p) return () => {};
    const timer = setTimeout(() => void this.recoverPage(p, why), ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  }

  /** Throw away a browser that no longer answers at all; this session restores on next use. */
  private async restartBrowser(why: string) {
    const browser = this.browser;
    this.browserLost();
    if (browser) await restartBrowser(`a tab ${why} and no new tab could be opened`);
  }

  /** Close the background tab that has been out of sight the longest. */
  private async closeOldestBackgroundTab(why: string) {
    const front = this.pages[this.activeIndex];
    const victim = this.pages
      .filter((t) => t !== front && !this.recovering.has(t))
      .sort((a, b) => (this.lastFront.get(a) ?? 0) - (this.lastFront.get(b) ?? 0))[0];
    if (!victim) return;
    this.log(`Closed a background tab${hostOf(victim.url()) ? ` (${hostOf(victim.url())})` : ""} because ${why}.`);
    await withTimeout(victim.close({ runBeforeUnload: false }), 5000, undefined);
    const i = this.pages.indexOf(victim);
    if (i !== -1) this.pages.splice(i, 1);
    this.activeIndex = Math.max(0, this.pages.indexOf(front));
    this.emitStatus();
  }

  /** Keep the tab count under MAX_TABS (each tab is a whole renderer process). */
  private async enforceTabLimit() {
    for (let guard = 0; this.pages.length > MAX_TABS() && guard < 20; guard++) {
      await this.closeOldestBackgroundTab(`more than ${MAX_TABS()} tabs were open (MAX_TABS_PER_SESSION)`);
    }
  }

  private async newTabInternal(): Promise<Page> {
    this.expectingTab++;
    let p: Page;
    try {
      p = await this.context.newPage();
    } finally {
      this.expectingTab--;
    }
    if (!this.pages.includes(p)) this.adopt(p);
    this.activeIndex = this.pages.indexOf(p);
    this.lastFront.set(p, Date.now());
    void this.enforceTabLimit();
    return p;
  }

  /**
   * A tab the agent loads out of sight (racing candidate sites). The pop-up blocker knows it's
   * ours; it stays in the background until switchTab shows it, and closing it removes it as usual.
   */
  async backgroundTab(): Promise<Page> {
    this.expectingTab++;
    let p: Page;
    try {
      p = await this.context.newPage();
    } finally {
      this.expectingTab--;
    }
    if (!this.pages.includes(p)) this.adopt(p);
    return p;
  }

  private adopt(p: Page) {
    this.pages.push(p);
    if (this.viewportOverride) void this.applyViewport(p, this.viewportOverride);
    p.on("close", () => {
      const i = this.pages.indexOf(p);
      if (i === -1) return;
      const lastUrl = p.url();
      this.pages.splice(i, 1);
      if (this.activeIndex >= this.pages.length) this.activeIndex = Math.max(0, this.pages.length - 1);
      // The last tab went away (closed, or its window was): a session always keeps one tab, so
      // the panel and your clicks never hit "no open tabs". It reopens where it was.
      if (!this.pages.length && this.status === "active") void this.ensureTab(lastUrl);
      else if (this.castPage === p) void this.startCast();
      this.emitStatus();
    });
    // A crashed renderer never recovers by itself; every call into it would fail or hang.
    p.on("crash", () => {
      this.log(`A tab${hostOf(p.url()) ? ` (${hostOf(p.url())})` : ""} crashed.`, "warn");
      void this.recoverPage(p, "crashed");
    });
    p.on("domcontentloaded", () => {
      void withTimeout(p.title(), 2000, "").then((t) => { if (t) this.titles.set(p, t); });
    });
    p.on("framenavigated", (f) => {
      if (f !== p.mainFrame()) return;
      if (this.pages[this.activeIndex] === p) this.resetView();
      this.emitStatus();
      this.schedulePersist();
    });
    p.on("dialog", (d) => {
      this.log(`Dismissed a page dialog: "${d.message().slice(0, 80)}"`);
      void d.dismiss().catch(() => {});
    });
    p.on("download", (d) => {
      this.log(`Blocked a download (${d.suggestedFilename()})`, "warn");
      void d.cancel().catch(() => {});
    });
    p.on("requestfailed", (req) => {
      try {
        if (!req.isNavigationRequest() || req.frame() !== p.mainFrame() || this.pages[this.activeIndex] !== p) return;
      } catch {
        return; // the frame is already gone
      }
      const error = req.failure()?.errorText || "";
      // Aborted = replaced by another navigation or a download, which isn't a load failure.
      if (/ERR_ABORTED|BLOCKED_BY_CLIENT/i.test(error)) return;
      this.openGate();
      this.setNav({ type: "nav", state: "failed", url: req.url(), error: navError(error) });
    });
  }

  private async onNewPage(p: Page) {
    if (this.pages.includes(p)) return;
    if (this.expectingTab > 0) {
      this.adopt(p);
      return;
    }
    // Unexpected tab/pop-up (ads, redirects): close it, unless the user opened it during takeover.
    if (this.takeover) {
      this.adopt(p);
      this.activeIndex = this.pages.indexOf(p);
      this.lastFront.set(p, Date.now());
      void this.enforceTabLimit();
      await this.startCast();
      this.emitStatus();
      return;
    }
    await p.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
    this.log(`Closed an unexpected pop-up${p.url() && p.url() !== "about:blank" ? ` (${hostOf(p.url())})` : ""}`);
    await p.close().catch(() => {});
  }

  async close(reason: "closed" | "suspended" = "closed") {
    this.stopTimers();
    this.detachBrowser();
    this.controlGeneration++;
    if (reason === "suspended") await this.persist().catch(() => {});
    this.status = reason;
    this.browserDisconnected = false;
    this.emitStatus();
    await withTimeout(this.stopCast(), 5000, undefined);
    // A context with a hung tab can take a long time to close; don't hold the caller.
    if (this.context) await withTimeout(this.context.close(), 15_000, undefined);
    if (reason === "closed") {
      await q("UPDATE browser_sessions SET status = 'closed', storage = NULL, tabs = '[]', updated_at = now() WHERE chat_id = $1", [this.chatId]);
    } else {
      await q("UPDATE browser_sessions SET status = 'suspended', updated_at = now() WHERE chat_id = $1", [this.chatId]);
    }
  }

  // ---- tabs ------------------------------------------------------------------

  active(): Page {
    const p = this.pages[this.activeIndex];
    if (!p) throw new Error("This session has no open tabs.");
    return p;
  }

  isActive() {
    return this.status === "active" && this.pages.some((p) => p.url() !== "about:blank");
  }

  async tabs(): Promise<TabInfo[]> {
    // A busy or frozen tab must not hold up the status of every other tab.
    return Promise.all(
      this.pages.map(async (p, i) => {
        const title = await withTimeout(p.title(), 1500, "");
        if (title) this.titles.set(p, title);
        return {
          index: i,
          title: title || this.titles.get(p) || hostOf(p.url()) || "New tab",
          url: p.url(),
          active: i === this.activeIndex,
        };
      })
    );
  }

  private reopening: Promise<Page | null> | null = null;
  /** The active tab, opening a fresh one (at `url`) if every tab is gone. Null if the browser is. */
  async ensureTab(url?: string): Promise<Page | null> {
    if (this.pages.length) return this.active();
    this.reopening ??= (async () => {
      try {
        const keep = url && /^https?:\/\//i.test(url) ? url : undefined;
        const p = await this.newTabInternal();
        if (keep) void p.goto(keep, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
        await this.front(p);
        await this.startCast();
        this.log(`The tab was closed, so a new one was opened${keep ? ` at ${hostOf(keep)}` : ""}.`);
        this.emitStatus();
        return p;
      } catch (e) {
        this.log(`Couldn't reopen a tab: ${e instanceof Error ? e.message.split("\n")[0] : e}`, "warn");
        return null;
      } finally {
        this.reopening = null;
      }
    })();
    return this.reopening;
  }

  async openTab(url?: string): Promise<Page> {
    const p = await this.newTabInternal();
    if (url) await p.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await this.front(p);
    await this.startCast();
    this.emitStatus();
    return p;
  }

  async switchTab(index: number) {
    if (index < 0 || index >= this.pages.length) throw new Error(`There is no tab ${index + 1} (${this.pages.length} open).`);
    this.activeIndex = index;
    this.lastFront.set(this.pages[index], Date.now());
    await this.front(this.active());
    await this.startCast();
    this.emitStatus();
  }

  async closeTab(index: number) {
    const p = this.pages[index];
    if (!p) throw new Error(`There is no tab ${index + 1}.`);
    if (this.pages.length === 1) await this.newTabInternal();
    await p.close();
    await this.startCast();
    this.emitStatus();
  }

  // ---- persistence ---------------------------------------------------------------

  private persistSoon: ReturnType<typeof setTimeout> | null = null;
  schedulePersist() {
    if (this.persistSoon) clearTimeout(this.persistSoon);
    this.persistSoon = setTimeout(() => void this.persist().catch(() => {}), 4000);
  }

  /** Save cookies and tabs. Concurrent calls share one save (plus one follow-up), never pile up. */
  persist(): Promise<void> {
    if (this.persisting) {
      this.persistAgain = true;
      return this.persisting;
    }
    const run = (async () => {
      try {
        do {
          this.persistAgain = false;
          await this.persistOnce();
        } while (this.persistAgain);
      } finally {
        this.persisting = null;
      }
    })();
    this.persisting = run;
    return run;
  }

  private async persistOnce() {
    if (!this.context || this.status === "closed") return;
    // Every browser call is bounded: a frozen tab must not stall saving the others.
    const storage = await withTimeout(this.context.storageState({ indexedDB: true }), 8000, null);
    // Remember any human check passed in this browser, for every chat from now on.
    if (storage?.cookies?.length) void rememberClearance(this.ownerId, storage.cookies).catch(() => {});
    const tabs: SavedTab[] = await Promise.all(
      this.pages.map(async (p) => {
        const [info, title] = await Promise.all([
          withTimeout(
            p.evaluate(() => {
              const v = document.querySelector("video");
              return { scrollY: window.scrollY, videoTime: v ? v.currentTime : 0 };
            }),
            2000,
            { scrollY: 0, videoTime: 0 }
          ),
          withTimeout(p.title(), 1500, ""),
        ]);
        return { url: p.url(), title: title || this.titles.get(p) || "", ...info };
      })
    );
    // A failed cookie read keeps the last saved cookies instead of wiping your logins.
    await q(
      `INSERT INTO browser_sessions (chat_id, owner_id, status, storage, tabs, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (chat_id) DO UPDATE SET status = EXCLUDED.status, storage = COALESCE(EXCLUDED.storage, browser_sessions.storage), tabs = EXCLUDED.tabs, updated_at = now()`,
      [this.chatId, this.ownerId, this.status === "restoring" ? "active" : this.status, storage ? JSON.stringify(storage) : null, JSON.stringify({ tabs, activeIndex: this.activeIndex, browserbaseSessionId: this.browserbaseSessionId, browserContextId: this.savedContextId })]
    );
  }

  // ---- events / live view ----------------------------------------------------------

  subscribe(fn: (e: BusEvent) => void, refreshRate = FPS_CAP()): () => void {
    clearTimeout(this.castIdleTimer);
    this.castIdleTimer = undefined;
    this.subs.add(fn);
    this.viewerRates.set(fn, Math.min(FPS_CAP(), Math.max(1, Number.isFinite(refreshRate) ? refreshRate : FPS_CAP())));
    void this.tabs().then(tabs => { if (this.subs.has(fn)) fn(this.statusEvent(tabs)); });
    for (const l of this.logs.slice(-20)) fn(l);
    for (const e of this.replay) fn(e);
    if (this.lastFrame) fn({ type: "frame", ...this.lastFrame });
    if (this.lastNav) fn(this.lastNav);
    // Show the agent's cursor where it was last, so it never "disappears" on reconnect.
    if (this.lastCursor) fn(this.lastCursor);
    if (this.status === "active") {
      void this.startCast();
      if (!this.lastFrame) this.requestFrameSoon();
      if (this.annotating) this.scheduleAnnotations(0);
    }
    // A new viewer needs the stream header, so playing media restarts its recording.
    if (this.audio) this.restartAudio();
    return () => {
      this.subs.delete(fn);
      this.viewerRates.delete(fn);
      if (!this.subs.size) {
        void this.releaseButtons();
        this.castIdleTimer = setTimeout(() => void this.stopCast(), CAST_IDLE_GRACE_MS);
        this.castIdleTimer.unref?.();
      }
    };
  }

  emit(e: BusEvent) {
    if (e.type === "plan" || e.type === "step" || e.type === "shot") {
      // Replay current step state, not every running/done transition forever.
      // Full task history and screenshots remain in their persisted records.
      const previous = e.type === "step" ? this.replay.findIndex(p => p.type === "step" && p.id === e.id)
        : e.type === "plan" ? this.replay.findIndex(p => p.type === "plan") : -1;
      if (previous >= 0) this.replay[previous] = e;
      else this.replay.push(e);
      if (this.replay.length > 256) this.replay.splice(this.replay[0].type === "plan" ? 1 : 0, this.replay.length - 256);
    }
    if (e.type === "cursor") this.lastCursor = { ...e, kind: "move" };
    for (const fn of this.subs) {
      try {
        fn(e);
      } catch {
        /* subscriber gone */
      }
    }
  }

  log(text: string, level: "info" | "warn" | "error" = "info") {
    const e = { type: "log" as const, text, level, at: Date.now() };
    this.logs.push(e);
    if (this.logs.length > 100) this.logs.shift();
    this.emit(e);
  }

  emitStatus() {
    if (!this.subs.size) return;
    void this.tabs().then(tabs => this.emit(this.statusEvent(tabs)));
  }

  private statusEvent(tabs: TabInfo[]): Extract<BusEvent, { type: "status" }> {
    return { type: "status", status: this.status, tabs, takeover: this.takeover, live: liveInfo(), running: this.running, control: this.controlVersion, epoch: this.viewEpoch, sessionId: this.sessionId, verification: this.verification, browserDisconnected: this.browserDisconnected || undefined };
  }

  setVerification(info: Omit<VerificationState, "active"> | null) {
    this.verification = info ? { active: true, ...info } : null;
    this.emitStatus();
  }

  // ---- sound ------------------------------------------------------------------------------

  private audio: { id: string; frame: Frame } | null = null;

  private onAudio(page: Page, frame: Frame, m: AudioMessage) {
    if (!m || typeof m.id !== "string") return;
    if (m.end) {
      if (this.audio?.id === m.id) {
        this.audio = null;
        this.emit({ type: "audio", id: m.id, end: true });
      }
      return;
    }
    if (page !== this.pages[this.activeIndex] || typeof m.data !== "string" || !this.subs.size) return;
    if (m.seq === 0) this.audio = { id: m.id, frame };
    if (this.audio?.id !== m.id) return;
    this.emit({ type: "audio", id: m.id, seq: m.seq, data: m.data });
  }

  /** Start the sound stream over (a fresh header), e.g. for a viewer that just joined or a tab switch. */
  private restartAudio(page = this.pages[this.activeIndex]) {
    if (!page) return;
    if (this.audio) {
      this.emit({ type: "audio", id: this.audio.id, end: true });
      this.audio = null;
    }
    // Sound is optional: it must never interrupt the picture or input.
    try {
      for (const frame of page.frames()) {
        void frame.evaluate(() => (window as unknown as { __senkoAudioRestart?: () => void }).__senkoAudioRestart?.()).catch(() => {});
      }
    } catch { /* page closing */ }
  }

  /** Coordinates queued for the previous document must never reach the next one. */
  private resetView() {
    this.controlGeneration++;
    // Keep the last real picture for a viewer who connects mid-navigation. It carries no epoch,
    // so input can't be aimed at it: coordinates only apply once the new document has a frame.
    if (this.lastFrame) this.lastFrame = { ...this.lastFrame, epoch: undefined };
    this.lastCursor = null;
    this.publisher?.reset();
    void this.releaseButtons();
    this.emit({ type: "reset", epoch: ++this.viewEpoch });
    if (this.annotating) this.scheduleAnnotations(ANNOTATE_INTERVAL_MS);
  }

  // ---- what the viewer is told about loading ----------------------------------------------

  private lastNav: Extract<BusEvent, { type: "nav" }> | null = null;
  private gateOpen = true;
  private gateTimer: ReturnType<typeof setTimeout> | undefined;
  private heldFrame: Extract<BusEvent, { type: "frame" }> | null = null;
  private emptyTimer: ReturnType<typeof setTimeout> | undefined;
  private firstFrameTimer: ReturnType<typeof setTimeout> | undefined;

  private setNav(e: Extract<BusEvent, { type: "nav" }>) {
    this.lastNav = e;
    this.emit(e);
  }

  private clearGate() {
    clearTimeout(this.gateTimer);
    clearTimeout(this.emptyTimer);
    clearTimeout(this.firstFrameTimer);
    this.gateTimer = this.emptyTimer = this.firstFrameTimer = undefined;
    this.heldFrame = null;
    this.gateOpen = true;
  }

  /** Hold frames for a document that hasn't painted. `ms` = 0 holds until something opens it. */
  private closeGate(ms: number) {
    clearTimeout(this.gateTimer);
    this.gateTimer = undefined;
    this.heldFrame = null;
    this.gateOpen = false;
    if (ms > 0) {
      this.gateTimer = setTimeout(() => this.openGate(), ms);
      this.gateTimer.unref?.();
    }
  }

  private openGate() {
    clearTimeout(this.gateTimer);
    this.gateTimer = undefined;
    if (this.gateOpen) return;
    this.gateOpen = true;
    const held = this.heldFrame;
    this.heldFrame = null;
    if (held) this.publisher?.push({ ...held, epoch: this.viewEpoch });
  }

  /** The new document painted (or finished): show it. */
  private markPainted(p: Page) {
    this.openGate();
    if (this.lastNav?.state === "loading") this.setNav({ type: "nav", state: "painted", url: p.url() });
  }

  /** After load, a page with nothing on it gets a clear message instead of a bare white view. */
  private checkEmptySoon(p: Page) {
    clearTimeout(this.emptyTimer);
    this.emptyTimer = setTimeout(async () => {
      if (p !== this.pages[this.activeIndex] || p.isClosed()) return;
      const empty = await withTimeout(
        p.evaluate(() => !(document.body?.innerText || "").trim() && !document.querySelector("img, video, canvas, svg, iframe, object, embed, input, button")),
        1500,
        false,
      );
      if (empty && p === this.pages[this.activeIndex] && /^https?:/i.test(p.url())) this.setNav({ type: "nav", state: "empty", url: p.url() });
    }, 1500);
    this.emptyTimer.unref?.();
  }

  /** Chrome doesn't always send a frame for a static page: ask for one. */
  private requestFrameSoon() {
    clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = setTimeout(async () => {
      const cast = this.cdp;
      const p = this.castPage;
      if (!cast || !p || this.lastFrame || !this.subs.size || !this.gateOpen || p.url() === "about:blank") return;
      const shot = await withTimeout(cast.send("Page.captureScreenshot", { format: "jpeg", quality: QUALITY() }), 3000, null).catch(() => null);
      if (!shot?.data || this.cdp !== cast || this.lastFrame) return;
      const size = p.viewportSize() || SCREEN;
      this.publisher?.push({ type: "frame", data: shot.data, width: size.width, height: size.height, epoch: this.viewEpoch });
    }, FIRST_FRAME_MS);
    this.firstFrameTimer.unref?.();
  }

  // ---- annotations ---------------------------------------------------------------------------

  annotating = false;
  private annotateTimer: ReturnType<typeof setTimeout> | undefined;
  private annotateBusy = false;
  private annotateLast = 0;

  /** Show or hide the element overlay. Off means no extra work in the page at all. */
  setAnnotations(on: boolean) {
    if (this.annotating === on) {
      if (on) this.scheduleAnnotations(0);
      return;
    }
    this.annotating = on;
    clearTimeout(this.annotateTimer);
    this.annotateTimer = undefined;
    if (on) this.scheduleAnnotations(0);
    else {
      const size = this.viewport();
      this.emit({ type: "annotations", items: [], width: size.width, height: size.height, scrollY: 0, epoch: this.viewEpoch });
    }
  }

  private scheduleAnnotations(delay = ANNOTATE_INTERVAL_MS) {
    if (!this.annotating || this.annotateTimer || !this.subs.size) return;
    const wait = Math.max(delay, this.annotateLast + ANNOTATE_INTERVAL_MS - Date.now(), 0);
    this.annotateTimer = setTimeout(() => {
      this.annotateTimer = undefined;
      void this.readAnnotations();
    }, wait);
    this.annotateTimer.unref?.();
  }

  private async readAnnotations() {
    const p = this.pages[this.activeIndex];
    if (!this.annotating || this.annotateBusy || !p || p.isClosed() || !this.subs.size || this.status !== "active") return;
    this.annotateBusy = true;
    this.annotateLast = Date.now();
    const epoch = this.viewEpoch;
    try {
      const snap = p.url() === "about:blank" ? null : await withTimeout(p.evaluate(ANNOTATE_SCRIPT, MAX_ANNOTATIONS).catch(() => null), 1200, null);
      // The page moved on while this was being read: its boxes would be in the wrong place.
      if (snap && this.annotating && epoch === this.viewEpoch && p === this.pages[this.activeIndex]) this.emit({ type: "annotations", ...snap, epoch });
    } finally {
      this.annotateBusy = false;
    }
  }

  /** The agent started or finished reading the page. */
  markInspecting(on: boolean) {
    if (this.annotating) this.emit({ type: "inspect", on });
  }

  private viewportOverride: { width: number; height: number } | null = null;

  /** Size the real page to the viewer's panel, so sites lay out for the space you see. */
  /** Size the real page to the live view panel (CSS px), like resizing a browser window. */
  async setViewport(width: number, height: number) {
    // A headed window or an explicitly configured UHD desktop keeps its own size.
    if (isHeaded() || (SCREEN.width === 3840 && SCREEN.height === 2160)) return;
    // Up to 4K: Chrome's screencast sends CSS-pixel frames, so the viewport is the resolution.
    const size = { width: Math.round(Math.min(3840, Math.max(320, width))), height: Math.round(Math.min(2160, Math.max(240, height))) };
    const cur = this.viewportOverride;
    if (cur && cur.width === size.width && cur.height === size.height) return;
    this.viewportOverride = size;
    await Promise.all(this.pages.map((p) => this.applyViewport(p, size)));
  }

  private async applyViewport(p: Page, size: { width: number; height: number }) {
    await p.setViewportSize(size).catch(() => {});
  }

  /** Viewport size of the active page in CSS pixels. */
  viewport() {
    return this.pages[this.activeIndex]?.viewportSize() || SCREEN;
  }

  async startCast() {
    const p = this.pages[this.activeIndex];
    if (!p || !this.subs.size) return;
    // Always stream the active tab ourselves, including on managed browsers: an embedded
    // provider debugger page shows its own chrome and tab picker, not this tab or the cursor.
    if (this.castPage === p && this.cdp) return;
    const generation = ++this.castGeneration;
    const task = this.castTask.catch(() => {}).then(async () => {
      if (generation !== this.castGeneration) return;
      await this.detachCast();
      if (generation !== this.castGeneration || !this.subs.size) return;
      await this.openCast(p, generation);
    });
    this.castTask = task;
    await task;
  }

  private async openCast(p: Page, generation: number) {
    let cdp: CDPSession | null = null;
    try {
      // Bounded: the cast steps run in a chain, so one hung step would freeze every later
      // tab switch and viewer change.
      cdp = await orTimeout(this.context.newCDPSession(p), 10_000, "starting the live view");
      if (generation !== this.castGeneration || !this.subs.size) { await withTimeout(cdp.detach(), 3000, undefined); return; }
      this.castPage = p;
      this.cdp = cdp;
      this.lastFrame = null;
      this.lastCursor = null;
      await this.releaseButtons();
      if (generation !== this.castGeneration || !this.subs.size) { await this.detachCast(); return; }
      const epoch = ++this.viewEpoch;
      this.emit({ type: "reset", epoch });
      // The sound follows the tab you're looking at.
      this.restartAudio(p);
      const cast = cdp;
      const publisher = createFramePublisher<Extract<BusEvent, { type: "frame" }>>(frame => {
        if (this.cdp !== cast || !this.subs.size || frame.epoch !== this.viewEpoch) return;
        this.lastFrame = { data: frame.data, width: frame.width, height: frame.height, epoch: frame.epoch };
        this.emit(frame);
      }, () => Math.max(1, ...this.viewerRates.values()));
      this.publisher = publisher;
      this.clearGate();
      const tree = await orTimeout(cdp.send("Page.getFrameTree"), 5000, "starting the live view");
      const mainFrame = tree.frameTree.frame.id;
      const startUrl = p.url();
      if (startUrl === "about:blank") {
        // A blank tab has nothing to show; its white document must not reach the viewer.
        this.closeGate(0);
        this.lastFrame = null;
        this.setNav({ type: "nav", state: "blank", url: startUrl });
      } else if (this.lastNav?.state === "blank") {
        this.setNav({ type: "nav", state: "painted", url: startUrl });
      }
      cdp.on("Page.frameStartedLoading", (e: { frameId: string }) => {
        if (this.cdp !== cast || e.frameId !== mainFrame) return;
        clearTimeout(this.emptyTimer);
        this.setNav({ type: "nav", state: "loading", url: p.url() });
      });
      cdp.on("Page.frameNavigated", (e: { frame: { id: string; url: string; parentId?: string } }) => {
        if (this.cdp !== cast || e.frame.id !== mainFrame) return;
        if (e.frame.url === "about:blank") {
          this.closeGate(0);
          this.lastFrame = null;
          this.setNav({ type: "nav", state: "blank", url: e.frame.url });
        } else {
          this.closeGate(PAINT_GATE_MS);
          this.setNav({ type: "nav", state: "loading", url: e.frame.url });
        }
      });
      cdp.on("Page.lifecycleEvent", (e: { frameId: string; name: string }) => {
        if (this.cdp !== cast || e.frameId !== mainFrame) return;
        // Content written into a blank tab paints without any navigation.
        if (e.name === "firstContentfulPaint" || e.name === "firstMeaningfulPaint") this.markPainted(p);
        else if (e.name === "load" && p.url() !== "about:blank") {
          // A page that only paints backgrounds never reports a contentful paint.
          const t = setTimeout(() => { if (this.cdp === cast) this.markPainted(p); }, 300);
          t.unref?.();
          this.checkEmptySoon(p);
        }
      });
      await cdp.send("Page.enable");
      await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true });
      cdp.on("Page.screencastFrame", (f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number; timestamp?: number } }) => {
        // Acknowledge immediately: delaying an ACK stalls Chrome's capture pipeline.
        void cast.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
        if (this.cdp !== cast || !this.subs.size) return;
        this.castFailures = 0;
        const frame = { type: "frame" as const, data: f.data, width: f.metadata.deviceWidth, height: f.metadata.deviceHeight, epoch: this.viewEpoch, capturedAt: f.metadata.timestamp === undefined ? undefined : Math.round(f.metadata.timestamp * 1000) };
        if (!this.gateOpen) { this.heldFrame = frame; return; }
        publisher.push(frame);
        if (this.annotating) this.scheduleAnnotations();
      });
      await orTimeout(cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: QUALITY(),
        // Scale only the encoded picture. CDP metadata still gives the full input viewport.
        // Up to 4K: frames are the viewport's CSS size, which matches the panel (setViewport),
        // so they're drawn 1:1. (The old 1280x800 cap blurred any bigger panel.) Only small
        // hosts scale them down to keep encoding fast.
        // Cap default screencast encoding at 1080p (4x faster JPEG encode & stream than 4K).
        maxWidth: Math.round(Math.min(3840, Math.max(320, Number(process.env.LIVE_MAX_WIDTH) || (smallHost() ? 1280 : 1920))) * SCALE()),
        maxHeight: Math.round(Math.min(2160, Math.max(240, Number(process.env.LIVE_MAX_HEIGHT) || (smallHost() ? 800 : 1080))) * SCALE()),
        everyNthFrame: 1,
      }), 10_000, "starting the live view");
      if (!this.lastFrame) this.requestFrameSoon();
    } catch {
      if (this.cdp === cdp) { this.publisher?.dispose(); this.publisher = null; this.clearGate(); this.cdp = null; this.castPage = null; }
      if (cdp) await withTimeout(cdp.detach(), 3000, undefined);
      // A failed start used to leave the view frozen until something else restarted it.
      const wait = CAST_RETRY_MS[this.castFailures++];
      if (wait !== undefined && generation === this.castGeneration && this.subs.size && !p.isClosed()) {
        const retry = setTimeout(() => {
          if (generation === this.castGeneration && !this.cdp) void this.startCast().catch(() => {});
        }, wait);
        retry.unref?.();
      } else if (wait === undefined && this.subs.size) {
        this.log("The live view couldn't start. The task keeps running; reopen the panel to retry.", "warn");
      }
    }
  }

  private castFailures = 0;

  async stopCast() {
    clearTimeout(this.castIdleTimer);
    this.castIdleTimer = undefined;
    const generation = ++this.castGeneration;
    await this.castTask.catch(() => {});
    if (generation === this.castGeneration) await this.detachCast();
  }

  private async detachCast() {
    this.publisher?.dispose();
    this.publisher = null;
    this.clearGate();
    const c = this.cdp;
    this.cdp = null;
    this.castPage = null;
    if (c) {
      await withTimeout(c.send("Page.stopScreencast"), 3000, undefined);
      await withTimeout(c.detach(), 3000, undefined);
    }
  }

  // ---- screenshots / page reading ------------------------------------------------------

  async screenshot(quality = 70): Promise<Buffer> {
    return this.active().screenshot({ type: "jpeg", quality, timeout: 15_000, scale: "css" });
  }

  /** Save a screenshot to the timeline (DB) and announce it. */
  async recordShot(label: string, buf?: Buffer): Promise<string | undefined> {
    try {
      const data = buf || (await this.screenshot(60));
      const id = newId("s_");
      await q("INSERT INTO screenshots (id, chat_id, label, url, data) VALUES ($1, $2, $3, $4, $5)", [
        id,
        this.chatId,
        label.slice(0, 200),
        this.pages[this.activeIndex]?.url() || "",
        data,
      ]);
      const keep = Number(process.env.SCREENSHOT_HISTORY || 300);
      await q(
        "DELETE FROM screenshots WHERE chat_id = $1 AND seq <= (SELECT seq FROM screenshots WHERE chat_id = $1 ORDER BY seq DESC OFFSET $2 LIMIT 1)",
        [this.chatId, keep]
      );
      this.emit({ type: "shot", id, label, at: Date.now() });
      return id;
    } catch {
      return undefined;
    }
  }

  async pageContext(withScreenshot: boolean) {
    const p = this.active();
    const text = await withTimeout(
      p.evaluate(() => (document.body?.innerText || "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, 5000)),
      10_000,
      ""
    );
    const tabs = (await this.tabs()).map((t) => `${t.index + 1}. ${t.title}${t.active ? " (active)" : ""}`).join(" | ");
    const screenshot = withScreenshot ? (await this.screenshot(60).catch(() => null))?.toString("base64") : undefined;
    return { url: p.url(), title: await withTimeout(p.title(), 1500, this.titles.get(p) || ""), text, tabs, screenshot };
  }

  // ---- user takeover input -----------------------------------------------------------------

  setTakeover(on: boolean, resetInput = false) {
    if (this.takeover === on && !resetInput) return;
    this.controlGeneration++;
    this.takeover = on;
    if (!on) {
      this.verification = null;
      this.schedulePersist();
    }
    // Release a drag before handing control to the agent, even if the viewer vanished.
    if (!on || resetInput) void this.releaseButtons();
    this.log(on ? "You took control of the browser." : "Control handed back to the agent.");
    this.emitStatus();
  }

  /** Fence cleanup from an older/replaced run; it must never unlock a newer run. */
  beginAgent(signal: AbortSignal) {
    this.agentLease = signal;
    this.running = true;
    this.verification = null;
    this.setTakeover(false);
    this.emitStatus();
  }

  endAgent(signal: AbortSignal) {
    if (this.agentLease !== signal) return;
    this.agentLease = null;
    this.running = false;
    this.setTakeover(true);
    this.emitStatus();
  }

  /** Serialize all viewers' batches at the browser, not just in each client's queue. */
  input(ev: InputEvent) { return this.inputBatch([ev]); }

  inputBatch(events: InputEvent[], expectedEpoch = this.viewEpoch, expectedControl = this.controlVersion) {
    if (this.queuedInputs + events.length > 512) return Promise.reject(new Error("Browser input queue is full."));
    this.queuedInputs += events.length;
    const generation = expectedControl;
    const page = this.pages[this.activeIndex];
    const task = this.inputTask.catch(() => {}).then(async () => {
      try {
        for (const event of events) {
          if (!this.takeover || generation !== this.controlGeneration || this.status !== "active" || page !== this.pages[this.activeIndex] || expectedEpoch !== this.viewEpoch) {
            throw new BrowserInputConflict("STALE_VIEW", "The browser view or ownership changed before this input was applied.", this.viewEpoch, this.controlVersion);
          }
          // A stuck event must never hold the queue: give up on it after INPUT_STALL_MS and
          // replace the tab (which also fails anything else still waiting on it).
          const work = this.applyInput(event);
          work.catch(() => {});
          try {
            await orTimeout(work, INPUT_STALL_MS(), "applying your input");
            this.inputStalls.delete(page);
          } catch (e) {
            if (e instanceof TimeoutError) {
              // First stall on a page whose scripts still run: drop just that event and keep
              // the page (and anything typed into it). A repeat, or a page that no longer
              // answers at all, gets a fresh tab.
              const strikes = (this.inputStalls.get(page) ?? 0) + 1;
              this.inputStalls.set(page, strikes);
              if (strikes < 2 && (await this.responsive(page, 3000))) {
                this.log("The page was slow to react to your input; skipped that one action.", "warn");
                throw new Error("The page was too slow to react, so that action was skipped. Try again.");
              }
              void this.recoverPage(page, "stopped reacting to input");
              throw new Error("The page stopped reacting to input, so its tab was reopened. Try again.");
            }
            throw e;
          }
        }
      } finally {
        this.queuedInputs -= events.length;
        if (generation !== this.controlGeneration || page !== this.pages[this.activeIndex] || expectedEpoch !== this.viewEpoch) await this.releaseButtons();
      }
    });
    this.inputTask = task;
    return task;
  }

  private async releaseButtons() {
    const held = [...this.heldButtons];
    this.heldButtons.clear();
    for (const [button, page] of held) await page.mouse.up({ button }).catch(() => {});
  }

  private async applyInput(ev: InputEvent) {
    this.lastUsed = Date.now();
    // Every tab was closed: reopen one rather than failing each click with "no open tabs".
    const p = this.pages.length ? this.active() : await this.ensureTab();
    if (!p) throw new Error("The browser closed. Open it again from the panel.");
    switch (ev.type) {
      case "click":
        await p.mouse.click(ev.x, ev.y, { button: ev.button || "left", clickCount: ev.double ? 2 : 1 });
        break;
      case "move":
        await p.mouse.move(ev.x, ev.y);
        break;
      case "down":
      case "up": {
        await p.mouse.move(ev.x, ev.y);
        if (ev.type === "down") {
          this.heldButtons.set(ev.button, p);
          await p.mouse.down({ button: ev.button, clickCount: ev.clickCount || 1 });
        } else {
          await p.mouse.up({ button: ev.button, clickCount: ev.clickCount || 1 });
          this.heldButtons.delete(ev.button);
        }
        break;
      }
      case "wheel": {
        if (ev.x !== undefined && ev.y !== undefined) await p.mouse.move(ev.x, ev.y);
        await p.mouse.wheel(ev.dx || 0, ev.dy || 0);
        break;
      }
      case "key":
        await p.keyboard.press(ev.key);
        break;
      case "text":
        await p.keyboard.insertText(ev.text);
        break;
      case "nav":
        // Navigation starts now, but DNS/network/load completion must not hold the
        // input queue hostage. The user can scroll, type or supersede it immediately.
        if (ev.action === "back") void p.goBack({ waitUntil: "commit", timeout: 15_000 }).catch(() => {});
        if (ev.action === "forward") void p.goForward({ waitUntil: "commit", timeout: 15_000 }).catch(() => {});
        if (ev.action === "reload") void p.reload({ waitUntil: "commit", timeout: 30_000 }).catch(() => {});
        break;
      case "goto": {
        const url = /^https?:\/\//i.test(ev.url) ? ev.url : `https://${ev.url}`;
        void p.goto(url, { waitUntil: "commit", timeout: 45_000 }).catch(e => {
          if (!String(e).includes("ERR_ABORTED")) this.log(`Navigation failed: ${String(e).split("\n")[0]}`, "warn");
        });
        break;
      }
    }
  }

}

export type InputEvent = BrowserInput;

export class BrowserInputConflict extends Error {
  constructor(public code: "STALE_VIEW", message: string, public epoch: number, public control?: number) { super(message); }
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Chromium's network error, in words. */
export function navError(code: string): string {
  if (/NAME_NOT_RESOLVED/.test(code)) return "That address doesn't exist.";
  if (/TIMED_OUT/.test(code)) return "The site took too long to respond.";
  if (/CONNECTION_(REFUSED|RESET|CLOSED)/.test(code)) return "The site refused the connection.";
  if (/INTERNET_DISCONNECTED|NETWORK_CHANGED/.test(code)) return "The browser lost its connection.";
  if (/CERT/.test(code)) return "The site's security certificate is invalid.";
  return "The page couldn't be loaded.";
}

// ---- manager ------------------------------------------------------------------------------

class SessionManager {
  private live = new Map<string, BrowserSession>();
  private starting = new Map<string, Promise<BrowserSession>>();

  async savedBrowserbaseSession(chatId: string, ownerId: string): Promise<string | undefined> {
    const row = await q1<{ tabs: unknown }>(
      "SELECT tabs FROM browser_sessions WHERE chat_id = $1 AND owner_id = $2 AND status <> 'closed'",
      [chatId, ownerId],
    );
    return json<SavedSession>(row?.tabs, {}).browserbaseSessionId;
  }

  get(chatId: string): BrowserSession | undefined {
    const s = this.live.get(chatId);
    if (s) s.lastUsed = Date.now();
    return s;
  }

  /** Status for the UI, from memory or the database. */
  async status(chatId: string): Promise<{ status: SessionStatus; tabs: TabInfo[] }> {
    const s = this.live.get(chatId);
    if (s) return { status: s.status, tabs: await s.tabs() };
    if (this.starting.has(chatId)) return { status: "restoring", tabs: [] };
    const row = await q1<{ status: string; tabs: unknown }>("SELECT status, tabs FROM browser_sessions WHERE chat_id = $1", [chatId]);
    if (!row || row.status === "closed") return { status: "closed", tabs: [] };
    const saved = json<SavedSession>(row.tabs, {});
    // Saved but not in memory (server restarted, or evicted for memory): it restores on next use.
    return {
      status: "suspended",
      tabs: (saved.tabs || []).map((t, i) => ({ index: i, title: t.title || hostOf(t.url), url: t.url, active: false })),
    };
  }

  /** Get the live session, restoring it from the database (or creating it) if needed. */
  async open(chatId: string, ownerId: string, opts: { fresh?: boolean } = {}): Promise<BrowserSession> {
    if (opts.fresh) await this.close(chatId);
    const pending = this.starting.get(chatId);
    if (pending) return pending;
    const existing = this.live.get(chatId);
    if (existing && existing.status !== "closed" && existing.status !== "suspended") {
      existing.lastUsed = Date.now();
      return existing;
    }
    const p = (async () => {
      if (existing?.status === "suspended") {
        this.live.delete(chatId);
        await existing.persist().catch(() => {});
      }
      await this.makeRoom(chatId);
      const row = opts.fresh
        ? null
        : await q1<{ status: string; storage: unknown; tabs: unknown }>("SELECT status, storage, tabs FROM browser_sessions WHERE chat_id = $1 AND owner_id = $2", [chatId, ownerId]);
      const saved =
        row && row.status !== "closed"
          ? { storage: json(row.storage, null), ...json<SavedSession>(row.tabs, {}) }
          : null;
      const s = new BrowserSession(chatId, ownerId);
      this.live.set(chatId, s);
      try {
        await s.start(saved);
      } catch (e) {
        this.live.delete(chatId);
        throw e;
      }
      return s;
    })();
    this.starting.set(chatId, p);
    try {
      return await p;
    } finally {
      this.starting.delete(chatId);
    }
  }

  async close(chatId: string) {
    const s = this.live.get(chatId);
    this.live.delete(chatId);
    if (s) await s.close("closed");
    else await q("UPDATE browser_sessions SET status = 'closed', storage = NULL, tabs = '[]' WHERE chat_id = $1", [chatId]);
  }

  /** Real limits only: too many live browsers, or the machine is low on memory. */
  private async makeRoom(forChat: string) {
    const lowMem = () => freeMemoryMB() < LOW_MEMORY_MB;
    while (this.live.size >= MAX_LIVE || (lowMem() && this.live.size > 0)) {
      const victims = [...this.live.values()].filter((s) => s.chatId !== forChat && !s.running).sort((a, b) => a.lastUsed - b.lastUsed);
      const v = victims[0];
      if (!v) break;
      const why = lowMem()
        ? `the server is low on memory (${freeMemoryMB()} MB free)`
        : `only ${MAX_LIVE} browser sessions fit in memory at once (MAX_LIVE_SESSIONS)`;
      v.log(`Session paused because ${why}. It was saved and will restore when you return.`, "warn");
      this.live.delete(v.chatId);
      await v.close("suspended");
    }
  }

  liveCount() {
    return this.live.size;
  }

  /** Forget a session in memory WITHOUT closing it in the DB (simulates a server restart; used by tests). */
  async dropFromMemory(chatId: string) {
    const s = this.live.get(chatId);
    if (!s) return;
    await s.persist();
    this.live.delete(chatId);
    s.release();
    await s.context.close().catch(() => {});
  }
}

const g = globalThis as unknown as { __sessions?: SessionManager };
export const sessions = (g.__sessions ??= new SessionManager());

export async function screenshotData(chatId: string, ownerId: string, id: string): Promise<Buffer | null> {
  const row = await q1<{ data: unknown }>(
    "SELECT s.data FROM screenshots s JOIN chats c ON c.id = s.chat_id WHERE s.id = $1 AND s.chat_id = $2 AND c.owner_id = $3",
    [id, chatId, ownerId]
  );
  return row ? toBuffer(row.data) : null;
}
