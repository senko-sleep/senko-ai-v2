import type { BrowserCommand } from "@/lib/browser-commands";
import type { ChatVideo } from "@/lib/chat-video";
import type { ComicCard } from "@/lib/comics/types";
import type { DiscoveryCard } from "@/lib/discovery/types";
import type { SearchCard } from "@/lib/search/types";
import type { SiteEmbedCard } from "@/lib/embed/types";
import type { VoiceProgress } from "@/lib/voice/progress";
import type { VoiceProduction } from "@/lib/voice/production";
export type { VoiceProgress } from "@/lib/voice/progress";
export type { VoiceProduction, VoiceSection, SectionDirection } from "@/lib/voice/production";

export type Mode = "chat" | "agent";

/** A voice message's audio (served by /api/uploads/:audioId). Mirrors VoiceMeta on the server. */
export interface VoiceNote {
  audioId: string;
  mime: string;
  engine: "senko-hybrid" | "senko" | "custom" | "elevenlabs" | "windows";
  voice: string;
  emotion?: string;
  seconds?: number;
  model?: string;
  modelKind?: "authored-formant-voicebank" | "pretrained-neural-blend";
  modelFingerprint?: string;
  segments?: number;
  character?: string;
  performance?: "director" | "contextual" | "neutral";
}

export interface Msg {
  id: string;
  /** The saved message's id, when the on-screen id is still the temporary one. */
  serverId?: string;
  role: "user" | "assistant";
  content: string;
  /** True while waiting for / receiving the reply. */
  pending?: boolean;
  voiceProgress?: VoiceProgress;
  error?: string;
  actions?: BrowserCommand[];
  /** Assistant suggested running this request in Agent mode. */
  suggestAgent?: boolean;
  /** A coding job this reply started in the workspace. */
  codeTask?: string;
  /** Set on assistant messages produced by an agent run. */
  agent?: { goal: string; status: "running" | "done" | "stopped" | "error" | "paused"; trail?: ({ label: string; url?: string } | string)[]; url?: string };
  /** e.g. "Groq · openai/gpt-oss-120b" */
  provider?: string;
  /** Attached images (ids served by /api/uploads/:id). */
  imageIds?: string[];
  /** Videos the agent sent into the chat. */
  videos?: ChatVideo[];
  /** In-chat comic reader card. */
  comic?: ComicCard;
  /** Universal in-chat Discovery Agent card. */
  discovery?: DiscoveryCard;
  /** Real web search results. */
  search?: SearchCard;
  /** A website embedded live in the reply. */
  embed?: SiteEmbedCard;
  /** The reply as a voice message in Senko's voice (content is the transcript). */
  voice?: VoiceNote;
  voiceError?: { code: string; message: string; retryAfter?: number };
  /** Per-section state of the recording (direction, audio, measured timings). */
  voiceProduction?: VoiceProduction;
  /** Senko's mood line for this reply. */
  mood?: string;
  /** Images scraped from many engines for an image request (first batch). */
  scrapedImages?: ScrapedImage[];
  /** Query the gallery uses to load more images. */
  imageQuery?: string;
  /** Pre-resolved image URLs keyed by imageQuery for dynamic UI components. */
  uiImages?: Record<string, string[]>;
  /** Live task steps shown in the mini-agent panel during a chat-mode research task. */
  miniAgentSteps?: AgentStep[];
  /** Whether the mini-agent is still running (steps not yet finalised). */
  miniAgentRunning?: boolean;
  /** Short label for the mini-agent task (e.g. "Searching YouTube"). */
  miniAgentLabel?: string;
  /** The model's streamed reasoning / thought summaries. */
  thoughts?: string;
  /** How long Senko worked before answering (ms), once known. */
  thinkingMs?: number;
  /** When this reply started (for the live "Thinking… 4s" timer). */
  startedAt?: number;
}

export interface ScrapedImage {
  url: string;
  alt?: string;
  source?: string;
  engine?: string;
  width?: number;
  height?: number;
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  imageIds: string[];
  meta: {
    providerLabel?: string;
    model?: string;
    actions?: BrowserCommand[];
    suggestAgent?: boolean;
    codeTask?: string;
    error?: string;
    agent?: { goal: string; status: string; trail?: ({ label: string; url?: string } | string)[]; url?: string };
    interrupted?: boolean;
    mood?: string;
    scrapedImages?: ScrapedImage[];
    imageQuery?: string;
    uiImages?: Record<string, string[]>;
    videos?: ChatVideo[];
    comic?: ComicCard;
    discovery?: DiscoveryCard;
    search?: SearchCard;
    embed?: SiteEmbedCard;
    voice?: VoiceNote;
    voiceProgress?: VoiceProgress;
    voiceError?: { code: string; message: string; retryAfter?: number };
    voiceProduction?: VoiceProduction;
    thinking?: { steps: AgentStep[]; thoughts?: string; ms?: number };
  };
}

export function fromStored(m: StoredMessage): Msg {
  const meta = m.meta || {};
  const status = meta.agent?.status;
  // Replies saved before the server pulled out mood tags still carry them in the text.
  const legacyMood = m.role === "assistant" ? /\[STATUS:[^:\]\n]*:([^\]\n]*)\]/i.exec(m.content)?.[1]?.trim() : undefined;
  const content = legacyMood !== undefined ? stripLiveTags(m.content).replace(/[ \t]+\n/g, "\n").trim() : m.content;
  return {
    id: m.id,
    role: m.role,
    content,
    imageIds: m.imageIds,
    videos: meta.videos?.length ? meta.videos : undefined,
    comic: meta.comic,
    discovery: meta.discovery,
    search: meta.search,
    embed: meta.embed,
    voice: meta.voice?.audioId ? meta.voice : undefined,
    voiceProgress: meta.voiceProgress || (meta.voice?.segments ? { phase: "ready", completed: meta.voice.segments, total: meta.voice.segments, seconds: meta.voice.seconds } : undefined),
    voiceError: meta.voiceError,
    voiceProduction: meta.voiceProduction,
    error: meta.error && !m.content ? meta.error : undefined,
    actions: meta.actions,
    suggestAgent: meta.suggestAgent,
    codeTask: meta.codeTask,
    mood: meta.mood || legacyMood || undefined,
    scrapedImages: meta.scrapedImages?.length ? meta.scrapedImages : undefined,
    imageQuery: meta.imageQuery || undefined,
    uiImages: meta.uiImages || undefined,
    miniAgentSteps: meta.thinking?.steps?.length ? meta.thinking.steps : undefined,
    thoughts: meta.thinking?.thoughts || undefined,
    thinkingMs: meta.thinking?.ms,
    provider: meta.providerLabel ? `${meta.providerLabel}${meta.model ? ` · ${meta.model}` : ""}` : undefined,
    agent: meta.agent
      ? {
          goal: meta.agent.goal,
          // A run that was still going when the page loaded is shown as stopped.
          status: status === "done" || status === "error" || status === "paused" ? status : "stopped",
          trail: meta.agent.trail,
          url: meta.agent.url,
        }
      : undefined,
  };
}

export interface Suggestion {
  id: string;
  title: string;
  prompt: string;
  icon: string;
  mode: Mode;
}

export interface AgentStep {
  id: number;
  label: string;
  status: "running" | "done" | "error";
  detail?: string;
  url?: string;
  shotId?: string;
}

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface VerificationInfo {
  active: boolean;
  provider: string;
  host: string;
  summary: string;
}

export interface ApprovalInfo {
  key: string;
  summary: string;
  category: "financial" | "destructive" | "security" | "external" | "none";
  reasons: string[];
  url: string;
}

export interface ProviderInfo {
  id: string;
  label: string;
  available: boolean;
  model?: string;
  detail?: string;
  local: boolean;
}

let counter = 0;
/** Works on plain-http LAN addresses too, where crypto.randomUUID is unavailable. */
export function uid(): string {
  counter = (counter + 1) % 1e6;
  return `${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Read a text/event-stream response, calling onData with each JSON payload. */
export async function readSSE(res: Response, onData: (data: unknown) => void): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("The server sent an empty response.");
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split("\n\n");
    buf = parts.pop() || "";
    for (const part of parts) {
      for (const line of part.split("\n")) {
        if (!line.startsWith("data:")) continue; // ": ping" keepalives etc.
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          onData(JSON.parse(data));
        } catch {
          /* ignore partial/malformed line */
        }
      }
    }
  }
}

/** Turn a failed fetch Response into a readable message. */
export async function errorFromResponse(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text);
    if (j.error) return String(j.error);
  } catch {
    /* not JSON */
  }
  if (res.status === 401) return "Not signed in to the app (wrong or missing password).";
  if (res.status === 404) return "The server route wasn't found. Is the app up to date?";
  // Hosts (Railway, Render, etc.) reply with a full HTML error page when the app crashes or restarts.
  // Don't dump that markup into the chat.
  if (/^\s*(<!doctype|<html|<head)/i.test(text)) {
    return res.status >= 500
      ? `The server hit an error (${res.status}). The host returned an error page, so the app may have crashed, run out of memory or be restarting. Try again shortly and check the server logs if it persists.`
      : `Request failed (${res.status}).`;
  }
  if (res.status >= 500) return `The server hit an error (${res.status}). ${text.slice(0, 200)}`;
  return `Request failed (${res.status}). ${text.slice(0, 200)}`;
}

export function networkError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/timed out|timeout/i.test(msg)) {
    return "The server took too long to respond. Check that the app and its local database are running, then try again.";
  }
  if (/failed to fetch|network ?error|load failed|connection (was )?(reset|closed|lost)/i.test(msg)) {
    return "Couldn't reach the server. Check your connection, or that the app is still running.";
  }
  return msg;
}

export const AGENT_TAG_RE = /\[\[\s*agent\s*\]\]/gi;
const MEMORY_TAG_RE = /\[(?:MEMORY|STATUS):[^\]\n]*\]?/gi;
const IMAGES_TAG_RE = /\[\[\s*images?\s*:[^\]\n]*(?:\]\]?)?/gi;
const CODE_TAG_RE = /\[\[\s*code\s*:[^\]\n]*(?:\]\]?)?/gi;
const EMBED_TAG_RE = /\[\[\s*embed\s*:[^\]\n]*(?:\]\]?)?/gi;
const VOICE_TAG_RE = /\[\[\s*voice\s*(?:\]\]?)?/gi;

/** Hide tags the server strips anyway ([[agent]], [[images: ..]], [MEMORY:..]) while a reply is still streaming. */
export function stripLiveTags(text: string): string {
  return text.replace(AGENT_TAG_RE, "").replace(MEMORY_TAG_RE, "").replace(IMAGES_TAG_RE, "").replace(CODE_TAG_RE, "").replace(EMBED_TAG_RE, "").replace(VOICE_TAG_RE, "");
}
