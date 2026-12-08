import { NextRequest } from "next/server";
import { addMessage, maybeTitle, requireChat, truncateMessagesFrom, type TruncateTarget } from "@/lib/server/chats";
import { errorResponse, HttpError, identify } from "@/lib/server/identity";
import { reply } from "@/lib/server/reply";
import { requestedVoiceSeconds, suggestedVoiceSeconds } from "@/lib/voice/intent";
import { validateVoiceInput, voiceLimits } from "@/lib/server/voice-policy";
import type { AgentAction } from "@/lib/agent/task";
import type { DiscoveryAction } from "@/lib/discovery/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function parseDiscoveryAction(value: unknown): DiscoveryAction | undefined {
  if (!value || typeof value !== "object") return undefined;
  const a = value as Record<string, unknown>;
  const taskId = typeof a.taskId === "string" ? a.taskId.slice(0, 120) : "";
  const label = typeof a.label === "string" ? a.label.slice(0, 200) : "";
  if (!taskId || !label) return undefined;
  if (a.type === "select_source" && typeof a.siteId === "string") return { type: "select_source", taskId, siteId: a.siteId.slice(0, 120), label };
  if (a.type === "select_item" && typeof a.itemId === "string") return { type: "select_item", taskId, itemId: a.itemId.slice(0, 120), label };
  if (a.type === "auto_pick") return { type: "auto_pick", taskId, label };
  if (a.type === "open_in_app" && typeof a.url === "string" && typeof a.title === "string") return { type: "open_in_app", taskId, url: a.url.slice(0, 1000), title: a.title.slice(0, 200), label };
  if (a.type === "switch_source") return { type: "switch_source", taskId, label };
  if (a.type === "show_alternatives") return { type: "show_alternatives", taskId, label };
  if (a.type === "retry_discovery") return { type: "retry_discovery", taskId, refinedQuery: typeof a.refinedQuery === "string" ? a.refinedQuery.slice(0, 200) : undefined, label };
  return undefined;
}

function parseAgentAction(value: unknown): AgentAction | undefined {
  if (!value || typeof value !== "object") return undefined;
  const action = value as Record<string, unknown>;
  if (action.type === "select_source" && typeof action.sourceId === "string") return { type: "select_source", sourceId: action.sourceId.slice(0, 120) };
  if ((action.type === "select_result" || action.type === "open_result") && typeof action.resultId === "string") return { type: action.type, resultId: action.resultId.slice(0, 300) };
  if (action.type === "retry") return { type: "retry", sourceId: typeof action.sourceId === "string" ? action.sourceId.slice(0, 120) : undefined };
  if (action.type === "refine_search" && typeof action.query === "string") return { type: "refine_search", query: action.query.slice(0, 500) };
  return undefined;
}

/**
 * POST { content, imageIds?, provider?, record?, truncateFrom? }
 *  - normal: saves your message, streams the AI reply word by word (SSE), saves the reply.
 *  - record: { content, actions } just saves a reply the app produced itself (quick browser commands).
 *  - truncateFrom: { messageId?, index? } rewinds chat history from that message onward before saving.
 * SSE events: start {userMessageId, assistantMessageId, provider, providerLabel, model}
 *             delta {text} | done {message} | error {error, assistantMessageId}
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let who;
  let chatId: string;
  let body: {
    content?: string;
    imageIds?: string[];
    provider?: string;
    timeZone?: string;
    voiceDurationSeconds?: number;
    record?: { content: string; actions?: { url: string; label: string }[] };
    truncateFrom?: TruncateTarget;
    agentAction?: unknown;
    discoveryAction?: unknown;
  };
  try {
    who = await identify(req);
    chatId = (await params).id;
    await requireChat(who.ownerId, chatId);
    body = await req.json().catch(() => ({}));
  } catch (e) {
    return errorResponse(e);
  }

  const content = String(body.content || "").slice(0, 100_000);
  const imageIds = Array.isArray(body.imageIds) ? body.imageIds.filter((x) => typeof x === "string").slice(0, 20) : [];
  if (!content.trim() && !imageIds.length) return errorResponse(new HttpError(400, "Message is empty."));
  // A length read from the message ("a 30 minute story") is clamped to what the server allows,
  // never refused: the user asked for audio and should get the closest recording possible.
  const spokenLength = requestedVoiceSeconds(content);
  const limits = voiceLimits();
  const voiceDuration = (spokenLength !== undefined ? Math.max(limits.minSeconds, Math.min(limits.maxSeconds, Math.round(spokenLength))) : undefined) ?? body.voiceDurationSeconds ?? suggestedVoiceSeconds(content);
  try {
    if (body.voiceDurationSeconds !== undefined) validateVoiceInput("Voice request", body.voiceDurationSeconds);
  } catch (error) { return errorResponse(error); }

  if (body.truncateFrom && typeof body.truncateFrom === "object") {
    await truncateMessagesFrom(chatId, body.truncateFrom);
  }

  if (body.record) {
    const userMessageId = await addMessage(chatId, "user", content, imageIds);
    await maybeTitle(chatId, content);
    const id = await addMessage(chatId, "assistant", String(body.record.content || ""), [], { actions: body.record.actions || [] });
    return Response.json({ userMessageId, assistantMessageId: id });
  }

  const encoder = new TextEncoder();
  const ctl = new AbortController();
  req.signal.addEventListener("abort", () => ctl.abort(), { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (data: unknown) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          open = false;
        }
      };
      const ping = setInterval(() => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          open = false;
        }
      }, 15_000);
      try {
        const message = await reply({
          ownerId: who.ownerId,
          chatId,
          content,
          agentAction: parseAgentAction(body.agentAction),
          voiceDurationSeconds: voiceDuration,
          imageIds,
          provider: body.provider,
          timeZone: typeof body.timeZone === "string" ? body.timeZone.slice(0, 64) : undefined,
          discoveryAction: parseDiscoveryAction(body.discoveryAction),
          signal: ctl.signal,
          onStart: (info) => send({ type: "start", ...info }),
          onDelta: (text) => send({ type: "delta", text }),
          onPreview: (content) => send({ type: "preview", content }),
          onImages: (info) => send({ type: "images", ...info }),
          onMiniAgentStep: (step) => send({ type: "mini_agent_step", step }),
          onThought: (text) => send({ type: "thought", text }),
          onVoiceProgress: (progress) => send({ type: "voice_progress", progress }),
        });
        if (message.meta.error && !message.content) send({ type: "error", error: message.meta.error, assistantMessageId: message.id });
        else send({ type: "done", message });
      } catch (e) {
        send({ type: "error", error: e instanceof Error ? e.message : String(e) });
      } finally {
        clearInterval(ping);
        open = false;
        try {
          controller.close();
        } catch {
          /* closed */
        }
      }
    },
    cancel() {
      ctl.abort();
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}
