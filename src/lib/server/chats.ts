// Chat, message and image storage helpers (all scoped to an owner).
import { HttpError } from "./identity";
import { json, newId, q, q1, toBuffer } from "./db";
import type { ImagePart, LlmMessage } from "@/lib/llm";
import { toolNote } from "./turn-context";

export interface MessageMeta {
  agentAction?: import("@/lib/agent/task").AgentAction;
  provider?: string;
  providerLabel?: string;
  model?: string;
  actions?: { url: string; label: string }[];
  suggestAgent?: boolean;
  /** A coding job the reply handed off to the workspace ([[code: goal]]). */
  codeTask?: string;
  error?: string;
  agent?: { goal: string; status: string; trail?: ({ label: string; url?: string } | string)[]; url?: string };
  interrupted?: boolean;
  /** Senko's mood line for this reply (from the persona's status tag). */
  mood?: string;
  /** First batch of images scraped across engines for an image request in Chat mode. */
  scrapedImages?: { url: string; alt?: string; source?: string; engine?: string }[];
  /** Search query used for scrapedImages (the gallery fetches more pages with it). */
  imageQuery?: string;
  /** Pre-resolved image URLs keyed by imageQuery for dynamic UI components. */
  uiImages?: Record<string, string[]>;
  /** Videos the agent sent into the chat. */
  videos?: import("@/lib/chat-video").ChatVideo[];
  /** The in-chat comic reader card (site picker, top results, or the reader). */
  comic?: import("@/lib/comics/types").ComicCard;
  /** Universal in-chat Discovery Agent card (sources, items, picked, or recovery). */
  discovery?: import("@/lib/discovery/types").DiscoveryCard;
  /** Real web search results shown as a results card. */
  search?: import("@/lib/search/types").SearchCard;
  /** A website embedded live in the reply ("send me an embed of example.com"). */
  embed?: import("@/lib/embed/types").SiteEmbedCard;
  /** The reply as a voice message in Senko's voice (the content is its transcript). */
  voice?: import("./voice").VoiceMeta;
  voiceError?: { code: string; message: string; retryAfter?: number };
  /** Per-section state of the recording: direction, audio, measured timings, errors. */
  voiceProduction?: import("@/lib/voice/production").VoiceProduction;
  /** What Senko did and thought before answering (the "Thought for Ns" dropdown). */
  thinking?: {
    steps: { id: number; label: string; status: "running" | "done" | "error"; detail?: string; url?: string }[];
    thoughts?: string;
    /** Time from the request to the first words of the answer. */
    ms?: number;
  };
}

export interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  imageIds: string[];
  meta: MessageMeta;
  createdAt: string;
}

export interface TruncateTarget {
  messageId?: string;
  index?: number;
}

export async function listChats(ownerId: string) {
  return q<{ id: string; title: string; updated_at: string }>(
    "SELECT id, title, updated_at FROM chats WHERE owner_id = $1 ORDER BY updated_at DESC LIMIT 500",
    [ownerId]
  );
}

export async function createChat(ownerId: string, title = "New chat") {
  const id = newId("c_");
  await q("INSERT INTO chats (id, owner_id, title) VALUES ($1, $2, $3)", [id, ownerId, title.slice(0, 120)]);
  return { id, title };
}

export async function requireChat(ownerId: string, chatId: string) {
  const chat = await q1<{ id: string; title: string }>("SELECT id, title FROM chats WHERE id = $1 AND owner_id = $2", [chatId, ownerId]);
  if (!chat) throw new HttpError(404, "Chat not found.");
  return chat;
}

export async function getMessages(chatId: string, limit = 400): Promise<StoredMessage[]> {
  const rows = await q<{ id: string; role: string; content: string; image_ids: unknown; meta: unknown; created_at: string }>(
    `SELECT id, role, content, image_ids, meta, created_at FROM (
       SELECT * FROM messages WHERE chat_id = $1 ORDER BY seq DESC LIMIT $2
     ) t ORDER BY seq ASC`,
    [chatId, limit]
  );
  return rows.map((r) => ({
    id: r.id,
    role: r.role as "user" | "assistant",
    content: r.content,
    imageIds: json<string[]>(r.image_ids, []),
    meta: json<MessageMeta>(r.meta, {}),
    createdAt: r.created_at,
  }));
}

export async function addMessage(
  chatId: string,
  role: "user" | "assistant",
  content: string,
  imageIds: string[] = [],
  meta: MessageMeta = {},
  id = newId("m_"),
  replyTo?: string
) {
  const rows = await q<{ id: string }>(`INSERT INTO messages (id, chat_id, role, content, image_ids, meta)
    SELECT $1, $2, $3, $4, $5::jsonb, $6::jsonb
    WHERE $7::text IS NULL OR $7 = (
      SELECT id FROM messages WHERE chat_id = $2 AND role = 'user' ORDER BY seq DESC LIMIT 1
    ) RETURNING id`, [
    id,
    chatId,
    role,
    content,
    JSON.stringify(imageIds),
    JSON.stringify(meta),
    replyTo ?? null,
  ]);
  if (!rows.length) throw new HttpError(409, "A newer message replaced this reply.");
  await q("UPDATE chats SET updated_at = now() WHERE id = $1", [chatId]);
  return id;
}

export async function updateMessage(id: string, content: string, meta: MessageMeta, imageIds?: string[]) {
  if (imageIds?.length) {
    await q("UPDATE messages SET content = $2, meta = $3, image_ids = $4 WHERE id = $1", [id, content, JSON.stringify(meta), JSON.stringify(imageIds)]);
  } else {
    await q("UPDATE messages SET content = $2, meta = $3 WHERE id = $1", [id, content, JSON.stringify(meta)]);
  }
}

/**
 * Rewind a chat to just before a given message so editing a user message
 * deletes that message and every subsequent turn in the conversation.
 */
export async function truncateMessagesFrom(chatId: string, target: TruncateTarget) {
  let targetSeq: number | string | undefined;
  if (target.messageId) {
    const row = await q1<{ seq: number | string }>("SELECT seq FROM messages WHERE chat_id = $1 AND id = $2", [chatId, target.messageId]);
    if (row) targetSeq = row.seq;
  }
  if (targetSeq === undefined && typeof target.index === "number" && target.index >= 0) {
    const rows = await q<{ seq: number | string }>(
      `SELECT seq FROM (
         SELECT seq FROM messages WHERE chat_id = $1 ORDER BY seq DESC LIMIT 400
       ) t ORDER BY seq ASC`,
      [chatId]
    );
    if (rows[target.index]) targetSeq = rows[target.index].seq;
  }
  if (targetSeq !== undefined) {
    await q("DELETE FROM messages WHERE chat_id = $1 AND seq >= $2", [chatId, targetSeq]);
    const remaining = await q1<{ c: number | string }>("SELECT COUNT(*) AS c FROM messages WHERE chat_id = $1", [chatId]);
    if (remaining && Number(remaining.c) === 0) {
      await q("UPDATE chats SET title = 'New chat', updated_at = now() WHERE id = $1", [chatId]);
    }
  }
}

export async function maybeTitle(chatId: string, firstUserText: string, provider?: string) {
  const chat = await q1<{ title: string }>("SELECT title FROM chats WHERE id = $1", [chatId]);
  if (chat && chat.title === "New chat" && firstUserText.trim()) {
    const t = firstUserText.trim().replace(/\s+/g, " ");
    const quick = t.length > 48 ? `${t.slice(0, 47)}…` : t;
    await q("UPDATE chats SET title = $2 WHERE id = $1", [chatId, quick]);
    // A short, specific title from the model, in the background so the reply isn't delayed.
    // It only replaces the quick title, never one you typed yourself.
    if (t.length > 24 || /\s/.test(t)) void aiTitle(chatId, t, quick, provider).catch(() => {});
  }
}

export function cleanTitle(raw: string): string | null {
  const t = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .split("\n").map((l) => l.trim()).find(Boolean)
    ?.replace(/^(title|chat title)\s*:\s*/i, "")
    .replace(/^["'“”‘’*#\s]+|["'“”‘’*.\s]+$/g, "")
    .trim();
  // Reject fragments from a cut-off reply ("Sen") and anything that isn't a short title.
  if (!t || t.length < 5 || t.length > 60 || /new chat/i.test(t) || (!/\s/.test(t) && t.length < 8)) return null;
  return t;
}

async function aiTitle(chatId: string, text: string, quick: string, provider?: string) {
  const { complete } = await import("@/lib/llm");
  const r = await complete(
    [
      { role: "system", content: "You name chat conversations. Reply with ONLY a title of 2-6 words in the user's language that names the SUBJECT they care about (e.g. \"search google images for eevee\" -> Eevee Image Search, \"what's the weather in Paris\" -> Paris Weather). Never just a website or tool name. Title Case, no quotes, no trailing period, no emoji." },
      { role: "user", content: `First message:\n${text.slice(0, 600)}` },
    ],
    { provider, maxTokens: 120, temperature: 0.2, fast: true, priority: "background", hedge: false, maxWaitMs: 8000, signal: AbortSignal.timeout(20_000) }
  );
  const title = cleanTitle(r.text);
  if (title) await q("UPDATE chats SET title = $2 WHERE id = $1 AND title = $3", [chatId, title, quick]);
}

// ---- images ----

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const OK_MIME = /^image\/(png|jpe?g|webp|gif)$/;

export async function saveImage(ownerId: string, mime: string, data: Buffer) {
  if (!OK_MIME.test(mime)) throw new HttpError(415, `Unsupported image type ${mime}. Use PNG, JPEG, WebP or GIF.`);
  if (data.length > MAX_IMAGE_BYTES) throw new HttpError(413, "Image is larger than 8 MB.");
  if (data.length < 20) throw new HttpError(400, "Image is empty.");
  const id = newId("i_");
  await q("INSERT INTO images (id, owner_id, mime, data) VALUES ($1, $2, $3, $4)", [id, ownerId, mime, data]);
  return id;
}

export async function loadImages(ownerId: string, ids: string[]): Promise<Map<string, ImagePart>> {
  const out = new Map<string, ImagePart>();
  if (!ids.length) return out;
  const rows = await q<{ id: string; mime: string; data: unknown }>(
    "SELECT id, mime, data FROM images WHERE owner_id = $1 AND id = ANY($2::text[])",
    [ownerId, ids]
  );
  for (const r of rows) out.set(r.id, { mime: r.mime, data: toBuffer(r.data).toString("base64") });
  return out;
}

/**
 * Turn stored messages into model input. The most recent images (up to
 * maxImages) are attached for real; older ones become a short placeholder so
 * the model knows they existed. Free providers cap images per request.
 */
export async function toLlmHistory(ownerId: string, msgs: StoredMessage[], maxImages = 6): Promise<LlmMessage[]> {
  const recent = msgs.slice(-40).filter((m) => !m.meta.error || m.content);
  const wanted: string[] = [];
  for (let i = recent.length - 1; i >= 0 && wanted.length < maxImages; i--) {
    for (const id of [...recent[i].imageIds].reverse()) {
      if (wanted.length < maxImages) wanted.push(id);
    }
  }
  const images = await loadImages(ownerId, wanted);
  return recent
    .filter((m) => m.content.trim() || m.imageIds.length)
    .map((m) => {
      const attached = m.imageIds.map((id) => images.get(id)).filter((x): x is ImagePart => !!x);
      const dropped = m.imageIds.length - attached.length;
      const note = dropped > 0 ? `\n[${dropped} earlier image(s) were shared here; not re-sent to save space]` : "";
      // What the reply's tool card really showed (results, the embedded site), not just its summary line.
      const tool = m.role === "assistant" ? toolNote(m.meta) : "";
      return {
        role: m.role,
        content: (m.content || (attached.length ? "(image)" : "")) + note + (tool ? `\n${tool}` : ""),
        ...(attached.length ? { images: attached } : {}),
      };
    });
}
