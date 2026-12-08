/**
 * The companion's nervous system: one small store that the app writes to (what the AI is doing,
 * its mood, voice loudness, what just happened) and that the orb, the page lighting and the
 * composer read from. Plain module state + listeners, so it works on every route without a provider.
 */

export type AiState = "idle" | "listening" | "thinking" | "speaking" | "voice" | "error";
export type Emotion =
  | "calm" | "curious" | "happy" | "confused" | "thinking" | "listening" | "speaking" | "surprised" | "sleepy"
  | "blush" | "mad" | "sad" | "love" | "excited"
  | "drowsy" | "yawn" | "wink" | "smug" | "hum" | "dizzy" | "focused";
export type AiMode = "chat" | "agent";
/** What the AI is busy with, so the room can show it: the words it's chewing on and how. */
export type TopicKind = "thinking" | "search" | "browse" | "image" | "code";
export interface Topic { words: string[]; kind: TopicKind }
/** A special look for what it's doing: reading glasses while it looks things up, a nightcap for bedtime stories. */
export type Activity = "story" | null;

export interface CompanionSnapshot {
  ai: AiState;
  /** The latest feeling the AI reported ("cheerful", "puzzled"…), already mapped to an emotion. */
  mood: Emotion;
  /** 0..1 loudness of the voice that is playing right now. */
  level: number;
  /** Bumped on every pulse so listeners can react to one-off moments. */
  pulse: { kind: PulseKind; at: number; rect?: Rect } | null;
  mode: AiMode;
  topic: Topic | null;
  /** Something the companion should point at right now. */
  point: { el: Element; say?: string; then?: () => void; at: number } | null;
  /** The face it just made because of what it said (">///<" blushes), for a moment. */
  emote: { emotion: Emotion; at: number; ms: number } | null;
  activity: Activity;
}

export type PulseKind = "message" | "done" | "error" | "typing" | "navigate" | "click" | "notice" | "images";
export interface Rect { x: number; y: number; width: number; height: number }

/** The light each emotion casts on the interface: [left light, right light, accent]. */
export const PALETTES: Record<Emotion | AiState, [string, string, string]> = {
  calm: ["#ff7a45", "#4d7dff", "#9a6bff"],
  idle: ["#ff7a45", "#4d7dff", "#9a6bff"],
  curious: ["#38d6ff", "#4d7dff", "#ff7aa8"],
  happy: ["#ffb347", "#ff6f91", "#ff7a45"],
  confused: ["#ffc15e", "#9a6bff", "#ff7a45"],
  thinking: ["#9a6bff", "#4d7dff", "#38d6ff"],
  listening: ["#4dd8ff", "#4d7dff", "#9a6bff"],
  speaking: ["#ff7a45", "#ff5d9e", "#9a6bff"],
  voice: ["#ff7a45", "#ff5d9e", "#9a6bff"],
  surprised: ["#4dfff0", "#ff6fd8", "#4d7dff"],
  sleepy: ["#3a3f9e", "#25306e", "#5a4bb0"],
  error: ["#ff5d6c", "#9a6bff", "#ff7a45"],
  blush: ["#ff8fb8", "#ff6f91", "#c98bff"],
  mad: ["#ff4b3e", "#ff7a1a", "#b0233a"],
  sad: ["#5b7bd6", "#3c4f9e", "#7a86c9"],
  love: ["#ff5fa2", "#ff8fc7", "#c46bff"],
  excited: ["#ffd23d", "#ff5d9e", "#38d6ff"],
  drowsy: ["#6b5fd0", "#3a4aa8", "#8a6bc9"],
  yawn: ["#7a6bd6", "#3f55b8", "#9a7bd0"],
  wink: ["#ff8f6b", "#ff6fa8", "#9a6bff"],
  smug: ["#ffa94d", "#b36bff", "#ff7a45"],
  hum: ["#7affc4", "#4d9dff", "#ff8fc7"],
  dizzy: ["#c6ff5e", "#ff6fd8", "#38d6ff"],
  focused: ["#38d6ff", "#4d7dff", "#7affc4"],
};

/** "cheerful", "a bit puzzled", "sleepy" -> the closest emotion the companion can show. */
export function moodToEmotion(mood: string | undefined | null): Emotion {
  const m = (mood || "").toLowerCase();
  if (!m) return "calm";
  if (/drows|yawn|tired|exhaust/.test(m)) return "drowsy";
  if (/sleep/.test(m)) return "sleepy";
  if (/smug|cheeky|sly|mischiev|teas|confident|cocky/.test(m)) return "smug";
  if (/wink|flirt/.test(m)) return "wink";
  if (/dizzy|overwhelm|whirl|spin/.test(m)) return "dizzy";
  if (/focus|determin|on it|busy|working/.test(m)) return "focused";
  if (/hum|sing|music|tune|vibe/.test(m)) return "hum";
  if (/blush|shy|embarrass|fluster|bashful|sheepish|flatter/.test(m)) return "blush";
  if (/mad|angry|anger|annoy|frustrat|grump|irritat|furious|huff|pout|indignant/.test(m)) return "mad";
  if (/sad|sorry|disappoint|lonely|hurt|gloom|down|melanchol|regret|upset|cry/.test(m)) return "sad";
  if (/love|ador|affection|heart|smitten|sweet|tender|fond/.test(m)) return "love";
  if (/excit|hype|thrill|ecstatic|pumped|yay|stoked|giddy|energetic/.test(m)) return "excited";
  if (/confus|puzzl|unsure|uncertain|hmm|perplex|lost|worr|anx/.test(m)) return "confused";
  if (/surpris|shock|amaz|wow|astonish|startl/.test(m)) return "surprised";
  if (/curious|interest|intrigu|wonder|explor|eager/.test(m)) return "curious";
  if (/think|focus|ponder|thought|concentrat|analy|serious|determin/.test(m)) return "thinking";
  if (/happy|cheer|joy|excit|glad|delight|playful|smug|proud|warm|love|affection|giggl|amus|fun|grateful|content|hype|silly|bubbly/.test(m)) return "happy";
  if (/calm|relax|chill|peace|gentle|soft|neutral|cozy/.test(m)) return "calm";
  return "calm";
}

/**
 * The faces people type, in the order they're checked: kaomoji and emoticons first (they're the
 * clearest), then emoji, then words like "hehe" or "hmph". Each says which face the bubble makes.
 */
const EMOTES: [RegExp, Emotion][] = [
  [/>\s*\/{2,}\s*<|\/\/\/|\(\s*\/\/\/\s*\)|>\s*_\s*<\s*;|\(\s*\*\s*\/\s*\w\s*\\\s*\*\s*\)|\bblush(es|ing|ed)?\b|😳|☺️|🥺|\bembarrass(ed|ing)\b|\bflustered\b|\b(s-so|s-stop|b-baka)\b/i, "blush"],
  [/<3|♥|❤️?|💕|💖|💗|💘|😍|🥰|😘|\(\s*♡|\blove (you|it|this|that)\b/i, "love"],
  [/[tT]\s*_\s*[tT]|;\s*_\s*;|;-;|\(\s*;\s*[_ω]\s*;\s*\)|:'\(|😢|😭|🥲|☹️|😞|😔|\b(sniff|sob|so sorry|i'm sorry)\b/i, "sad"],
  [/>:\(|>\s*:\s*\(|💢|😠|😡|😤|\(\s*`\s*[皿へ]\s*´\s*\)|\b(hmph|grr+|humph|how dare|baka)\b/i, "mad"],
  [/\bz{3,}\b|💤|😴|\*yawn\*|\byawn(s|ing)?\b|\bsleepy\b|\bgood ?night\b|\bsweet dreams\b/i, "drowsy"],
  [/;\)|;-\)|;D|😉|\*wink\*/i, "wink"],
  [/😏|\bheh(eh)?\b(?!e)|\b(smirk|told you so|of course i)\b|¬‿¬|\(\s*￣\s*ー\s*￣\s*\)/i, "smug"],
  [/@_@|[xX]_[xX]|😵|🌀|\b(dizzy|my head is spinning)\b/i, "dizzy"],
  [/[oO]_[oO]|0_0|😮|😲|😱|:[oO]\b|\b(whoa|woah|no way|what\?!)\b/i, "surprised"],
  [/\?\?+|🤔|\b(hmm+|huh|uhh+)\b|\(\s*・・\s*\)\?/i, "confused"],
  [/\\\(\s*[\^≧]\s*[o▽∇ω]\s*[\^≦]\s*\)\/|[!]{2,}|🎉|✨|🤩|\b(yay+|woo+|yippee|let's go+)\b/i, "excited"],
  [/♪|♫|🎵|🎶|\b(la la|hum(s|ming)?|~♪)\b/i, "hum"],
  [/\^\s*[_\-ω▽]?\s*\^|:\)|:-\)|:D|=\)|😊|😄|😁|😆|🙂|\b(hehe+|haha+|teehee|ehehe+|lol)\b|\(\s*\*\s*\^/i, "happy"],
];

const MILD = new Set<Emotion>(["happy", "confused", "excited", "hum"]);

/** The face that best matches some text it wrote, or null if it doesn't emote. The last emote wins. */
export function emoteFromText(text: string): Emotion | null {
  if (!text) return null;
  // Skip code: an "x_x" in a variable name isn't a feeling.
  const plain = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`]*`/g, " ").replace(/https?:\/\/\S+/g, " ");
  // A giggle or a "hmm" next to a ">///<" doesn't outweigh the blush: strong faces win, then the latest.
  let best: Emotion | null = null;
  let rank = -1;
  for (const [re, emotion] of EMOTES) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    let m: RegExpExecArray | null;
    while ((m = g.exec(plain))) {
      const r = (MILD.has(emotion) ? 0 : 1e6) + m.index;
      if (r > rank) { rank = r; best = emotion; }
      if (!m[0].length) g.lastIndex++;
    }
  }
  return best;
}

/** Someone asked for a story to fall asleep to. */
export function isStoryRequest(text: string): boolean {
  return /\bbed\s*-?\s*time\b|\bstor(y|ies)\b|\bfairy\s*tales?\b|\blullab(y|ies)\b|\bonce upon a time\b|\bread (me|us) (a|something)\b|\bhelp me (fall a)?sleep\b/i.test(text || "");
}

/** A line of its thinking, for the room to show (not part of the snapshot: it's a stream). */
export interface Thought { text: string; kind: TopicKind; at: number }
const thoughtListeners = new Set<(t: Thought) => void>();
const keyListeners = new Set<(k: { text: string; word: string; at: number }) => void>();
let lastThought = "";
/** Something it should carry into the chat: an image or video it just sent, found by its key. */
export interface CarryJob { key: string; kind: "image" | "video"; src?: string; label?: string }
const carryListeners = new Set<(jobs: CarryJob[]) => void>();
let carryBatch: CarryJob[] = [];
let carryTimer: ReturnType<typeof setTimeout> | undefined;
/** Where it's been told to hold itself right now (while carrying), in viewport pixels. */
let hold: { x: number; y: number } | null = null;

/** Markdown and filler off, cut at a word boundary: a short line that fits beside the chat. */
export function thoughtLine(text: string, max = 46): string {
  let t = (text || "")
    .replace(/```[\s\S]*?(```|$)/g, " ").replace(/`([^`]*)`/g, "$1").replace(/https?:\/\/(www\.)?/g, "")
    .replace(/[*_#>~|[\]]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(okay|ok|so|well|alright|now|hmm+|first|then|next|also)[,.:]?\s+/i, "")
    .replace(/^(the user|user)\s+(is asking|asks|wants|asked)( me)?( to| for| about)?\s*/i, "they want ")
    .replace(/^i (need|should|will|'ll|must|want) to\s+/i, "")
    .replace(/^let me\s+/i, "");
  if (!t) return "";
  t = t[0].toLowerCase() + t.slice(1);
  if (t.length <= max) return t.replace(/[.:;,]$/, "");
  const cut = t.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), max * 0.6)).replace(/[,.:;\s]+$/, "") + "…";
}

/** The newest finished sentences of a growing piece of reasoning, from a given offset. */
export function newThoughtLines(text: string, from: number): { lines: string[]; next: number } {
  const lines: string[] = [];
  const re = /[^.!?\n]+[.!?\n]+/g;
  re.lastIndex = from;
  let m: RegExpExecArray | null;
  let next = from;
  while ((m = re.exec(text))) {
    next = m.index + m[0].length;
    const line = thoughtLine(m[0]);
    if (line.length >= 8) lines.push(line);
  }
  return { lines, next };
}

let snap: CompanionSnapshot = { ai: "idle", mood: "calm", level: 0, pulse: null, mode: "chat", topic: null, point: null, emote: null, activity: null };
/** The companion is asleep: the room dims with it. */
let sleeping = false;
const listeners = new Set<(s: CompanionSnapshot) => void>();

function set(patch: Partial<CompanionSnapshot>) {
  const next = { ...snap, ...patch };
  if (next.ai === snap.ai && next.mood === snap.mood && next.level === snap.level && next.pulse === snap.pulse
    && next.mode === snap.mode && next.topic === snap.topic && next.point === snap.point
    && next.emote === snap.emote && next.activity === snap.activity) return;
  snap = next;
  paint();
  for (const fn of listeners) fn(snap);
}

/** The whole interface shares the companion's light: these variables drive the aura and composer. */
function paint() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const key: Emotion | AiState = snap.ai === "idle" ? (sleeping ? "sleepy" : snap.mood) : snap.ai;
  const [a, b, c] = PALETTES[key];
  root.dataset.aiState = snap.ai;
  root.dataset.aiMood = snap.mood;
  root.dataset.aiMode = snap.mode;
  root.style.setProperty("--sk-aura-a", a);
  root.style.setProperty("--sk-aura-b", b);
  root.style.setProperty("--sk-aura-c", c);
  const energy = { idle: 0.5, listening: 0.75, thinking: 0.85, speaking: 0.95, voice: 0.8 + snap.level * 0.4, error: 0.7 }[snap.ai];
  root.style.setProperty("--sk-aura-energy", ((sleeping || snap.mood === "sleepy") && snap.ai === "idle" ? 0.22 : energy).toFixed(3));
}

export const companion = {
  get: () => snap,
  subscribe(fn: (s: CompanionSnapshot) => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
  setAi(ai: AiState) { set({ ai }); },
  setMood(mood: string | Emotion | undefined | null) {
    const emotion = (mood && mood in PALETTES ? mood : moodToEmotion(mood)) as Emotion;
    set({ mood: emotion });
  },
  setSleeping(on: boolean) {
    if (on === sleeping) return;
    sleeping = on;
    paint();
    for (const fn of listeners) fn(snap);
  },
  setMode(mode: AiMode) { set({ mode }); },
  /** What the AI is reading, searching or thinking about. Pass "" to clear. */
  setTopic(text: string, kind: TopicKind = "thinking") {
    const words = keywords(text);
    const cur = snap.topic;
    if (!words.length) { if (cur) set({ topic: null }); return; }
    if (cur && cur.kind === kind && cur.words.join(" ") === words.join(" ")) return;
    set({ topic: { words, kind } });
  },
  /** Ask the companion to point at something (and optionally say a line, then do something). */
  point(el: Element | null, say?: string, then?: () => void) {
    if (!el) return;
    set({ point: { el, say, then, at: performance.now() } });
  },
  clearPoint() { if (snap.point) set({ point: null }); },
  /** Make a face for a moment because of something it said. */
  emote(emotion: Emotion | null, ms = 2600) {
    if (!emotion) return;
    set({ emote: { emotion, at: performance.now(), ms } });
  },
  setActivity(activity: Activity) { set({ activity }); },
  /** A line of what it's thinking or doing right now ("checking the episode list"). */
  think(text: string, kind: TopicKind = "thinking") {
    const line = thoughtLine(text);
    if (!line || line === lastThought) return;
    lastThought = line;
    const t = { text: line, kind, at: performance.now() };
    for (const fn of thoughtListeners) fn(t);
  },
  /** Carry these into the chat (sends that land together are carried together, as a stack). */
  carry(jobs: CarryJob[]) {
    if (!jobs.length) return;
    carryBatch.push(...jobs);
    clearTimeout(carryTimer);
    carryTimer = setTimeout(() => { const b = carryBatch; carryBatch = []; for (const fn of carryListeners) fn(b); }, 250);
  },
  onCarry(fn: (jobs: CarryJob[]) => void) { carryListeners.add(fn); return () => { carryListeners.delete(fn); }; },
  holdAt(x: number | null, y = 0) { hold = x === null ? null : { x, y }; },
  held: () => hold,
  onThought(fn: (t: Thought) => void) { thoughtListeners.add(fn); return () => { thoughtListeners.delete(fn); }; },
  /** What the user is typing, so the room can stir with it. */
  key(text: string) {
    const word = (text.match(/([\p{L}\p{N}'-]{2,})\s*$/u)?.[1] || "").slice(0, 20);
    const k = { text, word, at: performance.now() };
    for (const fn of keyListeners) fn(k);
  },
  onKey(fn: (k: { text: string; word: string; at: number }) => void) { keyListeners.add(fn); return () => { keyListeners.delete(fn); }; },
  setLevel(level: number) { set({ level: Math.max(0, Math.min(1, level)) }); },
  pulse(kind: PulseKind, rect?: Rect) { set({ pulse: { kind, at: performance.now(), rect } }); },
  /** The user is typing: listen for a moment, then go back to whatever the AI is doing. */
  typing: (() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return (rect?: Rect) => {
      if (snap.ai === "idle" || snap.ai === "listening") set({ ai: "listening" });
      if (!timer) companion.pulse("typing", rect);
      clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; if (snap.ai === "listening") set({ ai: "idle" }); }, 1800);
    };
  })(),
};

if (typeof window !== "undefined") queueMicrotask(paint);

const STOP = new Set("about above after again also and any are because been before being below between both but can could did does doing down during each few for from further had has have having her here hers him his how into its itself just let like make more most much must not now off once only other our ours out over own please same she should show some such than that the their them then there these they this those through too under until very was were what when where which while who whom why will with would you your yours tell give find look search open want need help get got could using use show me".split(" "));
/** The few words that carry a request: hosts, names and long words, no filler. */
function keywords(text: string): string[] {
  const out: string[] = [];
  for (const raw of (text || "").slice(0, 600).split(/[\s,;:!?()"“”'‘’[\]{}<>|]+/)) {
    let w = raw.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/.]+$/, "");
    if (/^[\w-]+\.[a-z]{2,}/i.test(w)) w = w.split("/")[0];
    else w = w.replace(/[^\p{L}\p{N}#+-]/gu, "");
    if (w.length < 3 || STOP.has(w.toLowerCase()) || /^\d+$/.test(w)) continue;
    if (!out.some((o) => o.toLowerCase() === w.toLowerCase())) out.push(w.length > 18 ? w.slice(0, 18) : w);
    if (out.length >= 8) break;
  }
  return out;
}

// ── Voice: follow how loud the playing audio is ─────────────────────────────────────────────

const tracked = new WeakMap<HTMLMediaElement, { analyser: AnalyserNode }>();
let audioCtx: AudioContext | null = null;

/**
 * Let the companion "speak" along with an audio element: its mouth and light follow the voice.
 * Safe to call on every play; the element is wired once and keeps playing through the speakers.
 */
export function followVoice(el: HTMLMediaElement) {
  if (typeof window === "undefined") return () => {};
  try {
    audioCtx ??= new AudioContext();
    void audioCtx.resume().catch(() => {});
    let entry = tracked.get(el);
    if (!entry) {
      const source = audioCtx.createMediaElementSource(el);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      analyser.connect(audioCtx.destination);
      entry = { analyser };
      tracked.set(el, entry);
    }
    const data = new Uint8Array(entry.analyser.fftSize);
    let frame = 0;
    companion.setAi("voice");
    const tick = () => {
      entry!.analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += ((v - 128) / 128) ** 2;
      companion.setLevel(Math.min(1, Math.sqrt(sum / data.length) * 3.2));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      companion.setLevel(0);
      if (companion.get().ai === "voice") companion.setAi("idle");
    };
  } catch {
    // Cross-origin audio without CORS can't be measured; the companion still shows it's speaking.
    companion.setAi("voice");
    return () => { if (companion.get().ai === "voice") companion.setAi("idle"); };
  }
}

// Development only: lets you (and screenshot scripts) drive the companion from the console.
if (typeof window !== "undefined" && process.env.NODE_ENV !== "production") {
  (window as unknown as { senkoCompanion: typeof companion }).senkoCompanion = companion;
}
