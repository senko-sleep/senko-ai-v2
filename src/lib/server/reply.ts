// One chat turn: build the history (with images and, if relevant, the live browser
// page), stream the AI reply, save it. Used by the chat API and the test suite.
import { openStream, type LlmMessage } from "@/lib/llm";
import { wantsGeneratedUI } from "@/lib/ui-generation";
import { enrichInlineUI, generateComposedUI } from "./ui-response";
import { buildEntityDossier, dossierPrompt, type EntityDossier } from "./entity-dossier";
import { DYNAMIC_UI_SYSTEM } from "@/lib/ui-prompt";
import { extractOpenTags } from "@/lib/browser-commands";
import { sessions } from "@/lib/agent/sessions";
import { addMessage, getMessages, maybeTitle, saveImage, toLlmHistory, type MessageMeta, type StoredMessage } from "./chats";
import { newId } from "./db";
import { absorbMemories, chatSystemPrompt, stripMemoryTags, takeStatusTag } from "./persona";
import { ADULT_IMAGE_QUERY, detectCollageRequest, detectImageFollowUp, detectImageIntentQuery, extractImagesTag, extractRequestedImageCount, parseImageGroups, searchMultiEngineImages, type ImageGroup, type ScrapedImage } from "./images";
import { gatherLiveGroundingNote, gatherEntityGroundingNote, extractEntityQuery, needsLiveWebGrounding } from "./grounding";
import { sanitizeYouTubeInReply, verifyYouTubeVideo } from "./youtube";
import { deduplicateVisualImages, onlyReachableImages, verifyGalleryImages } from "./gallery-images";
import { buildFallbackImageLayout, countChatLayoutImages, hasChatLayoutImages, injectFallbackChatLayout, splitChatLayouts, type ChatLayoutNode } from "@/lib/chat-layout";
import { canonicalImageKey } from "@/lib/image-selection";
import { lastSubject, resolveSubject } from "./subject-context";
import { checkAdultImageRequest } from "./adult-guard";
import { personalityFor, safeSearchFor } from "./persona";
import { geocode, PLACES_NOTE, singlePlaceQuery, wantsPlaces } from "./geocode";
import { discussionSubject, subjectSearchQuery, visualAnswerNote } from "./visual-intent";
import { wantsDeepThinking } from "./reply-depth";
import { comicTurn } from "./comic-reply";
import { discoveryTurn } from "./discovery-reply";
import type { DiscoveryAction } from "@/lib/discovery/types";
import { searchTurn } from "./search-reply";
import { embedTurn, runEmbedTurn } from "./embed-reply";
import { followContext } from "./turn-context";
import type { AgentAction } from "@/lib/agent/task";
import { detectVoiceRequest, suggestedVoiceSeconds, VOICE_REPLY_NOTE } from "@/lib/voice/intent";
import type { VoiceProgress } from "@/lib/voice/progress";
import { prepareSpokenReply } from "@/lib/voice/reply";
import { speechText, type VoiceMeta } from "./voice";
import { runProduction } from "./voice-production";
import { createProduction, type VoiceProduction } from "@/lib/voice/production";
import { fittedVoiceSeconds, validateVoiceInput, voiceLimits, VoiceError } from "./voice-policy";
import { extractCodeArtifacts } from "@/components/assistant/workspace-artifacts";
import { stripCodeBlocks, wantsCodeJob } from "@/lib/code-intent";
import { CodingWorkspaceRuntime, verifyAndSanitizeCodingClaims } from "@/lib/agent/coding-runtime";
import { isExecutableCodingRequest, materializeReplyFilesToWorkspace, runAutonomousCodingWorkflow } from "@/lib/agent/coding-agent";

const AGENT_TAG = /\[\[\s*agent\s*\]\]/gi;
const CODE_TAG = /\[\[\s*code\s*:\s*([^\]\n]{3,2000})\]\]/i;
/** The model chose the embed tool: [[embed: https://site]] (a URL it has, e.g. from results above). */
const EMBED_TAG = /\[\[\s*embed\s*:\s*(https?:\/\/[^\s|\]]+)[^\]\n]*\]\]/gi;
const ABOUT_PAGE =
  /\b(this|the|that|current)\s+(page|site|website|video|tab|episode|show|article|screen)\b|\bwhat('?s| is) (on|this)\b|\bon (the )?screen\b/i;

/** How many scraped images are stored on the message (the gallery loads the rest on demand). */
const STORED_IMAGES = 120;

export interface ReplyOptions {
  onVoiceProgress?: (progress: VoiceProgress) => void;
  ownerId: string;
  chatId: string;
  content: string;
  agentAction?: AgentAction;
  discoveryAction?: DiscoveryAction;
  voiceDurationSeconds?: number;
  imageIds?: string[];
  provider?: string;
  /** The user's IANA time zone (e.g. "America/New_York"), so "what time is it" is right. */
  timeZone?: string;
  signal?: AbortSignal;
  /** Tests only: pretend these providers fail. */
  simulateFail?: string[];
  onStart?: (info: { userMessageId: string; assistantMessageId: string; provider?: string; providerLabel?: string; model?: string }) => void;
  onDelta?: (text: string) => void;
  onPreview?: (content: string) => void;
  /** Fired as soon as images scraped for an image request are ready. */
  onImages?: (info: { query: string; images: ScrapedImage[] }) => void;
  /** Fired for each live mini-agent task step during grounding (YouTube search, verification, etc.). */
  onMiniAgentStep?: (step: { id: number; label: string; status: "running" | "done" | "error"; detail?: string; url?: string }) => void;
  /** The model's reasoning / thought summaries as they stream (shown in the "Thinking" dropdown). */
  onThought?: (text: string) => void;
}

type TraceStep = NonNullable<MessageMeta["thinking"]>["steps"][number];
const THINK_STEP = 51;
const WRITE_STEP = 52;
const MAX_THOUGHTS = 16_000;

const STORY_MODEL_WAIT_MS = 60_000;
const STORY_CONTINUATIONS = 2;
/** Below this, the model declined or failed rather than being cut off: don't push it to continue. */
const STORY_MIN_FIRST_WORDS = 40;
const wordsIn = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0);

/**
 * Write the story as one normal generation; the voice pipeline splits it into sections afterwards.
 * If a model is cut off partway, the next call continues from its last word, so nothing is rewritten.
 */
async function writeVoiceStory(opts: {
  messages: LlmMessage[];
  provider?: string;
  signal?: AbortSignal;
  simulateFail?: string[];
  compactSystem: string;
  minWords: number;
  maxWords: number;
  onThought?: (text: string) => void;
  /** Told how long a real rate limit will hold up the next model call. */
  onWait?: (ms: number) => void;
  onWords?: (words: number) => void;
}) {
  const enough = Math.ceil(opts.minWords * 0.6);
  let story = "";
  let writer: { provider: string; providerLabel: string; model: string } | undefined;
  for (let pass = 0; pass <= STORY_CONTINUATIONS && wordsIn(story) < opts.minWords; pass++) {
    const remaining = Math.max(120, opts.maxWords - wordsIn(story));
    const messages: LlmMessage[] = pass
      ? [...opts.messages, { role: "assistant", content: story }, { role: "user", content: `Continue the story from the exact point it stopped, in the same voice. Don't repeat or recap anything. Write up to ${remaining} more words, finish the story, and put the single [STATUS:mood:feeling] tag at the very end.` }]
      : opts.messages;
    let piece = "";
    let failure: unknown;
    try {
      // Go straight to the provider instead of waiting on local pacing estimates, with no
      // duplicate backup request: a story is the largest call this app makes.
      const opened = await openStream(messages, {
        provider: opts.provider, signal: opts.signal, simulateFail: opts.simulateFail, compactSystem: opts.compactSystem,
        eager: true, hedge: false, thinking: "off", onThought: opts.onThought, onWait: opts.onWait, maxWaitMs: STORY_MODEL_WAIT_MS,
        maxTokens: Math.min(8000, Math.max(1500, Math.ceil(remaining * 1.8))),
      });
      writer = { provider: opened.provider, providerLabel: opened.providerLabel, model: opened.model };
      for await (const chunk of opened.stream) {
        piece += chunk;
        opts.onWords?.(wordsIn(story) + wordsIn(piece));
      }
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      failure = error;
    }
    if (piece.trim()) {
      const kept = story.replace(/\[STATUS:[^\]\n]*\]\s*$/i, "").trimEnd();
      story = kept ? `${kept}${/[.!?…"”'’)*]$/.test(kept) ? "\n\n" : " "}${piece.trim()}` : piece.trim();
    }
    if (failure && !piece.trim()) {
      if (wordsIn(story) >= enough) break;
      throw failure;
    }
    if (!pass && wordsIn(story) < Math.min(STORY_MIN_FIRST_WORDS, enough)) break;
  }
  const words = wordsIn(story);
  if (!writer || words < enough) {
    console.warn(`[voice] Story: ${writer?.providerLabel} (${writer?.model}) returned ${words} of the ${enough} words needed`);
    throw new Error(`${writer?.providerLabel || "The model"} returned only ${words} of the ${enough} words needed, so no audio was made. It may have declined this request or cut off.`);
  }
  return { text: story, ...writer };
}

/** Records every step and thought of a reply so the dropdown can be shown again after a reload. */
function traceReply(o: ReplyOptions) {
  const startedAt = Date.now();
  const steps: TraceStep[] = [];
  let thoughts = "";
  let answeredAt = 0;
  const step: NonNullable<ReplyOptions["onMiniAgentStep"]> = (st) => {
    const i = steps.findIndex((x) => x.id === st.id);
    if (i >= 0) steps[i] = { ...steps[i], ...st };
    else steps.push({ ...st });
    o.onMiniAgentStep?.(st);
  };
  const thought = (t: string) => {
    if (thoughts.length < MAX_THOUGHTS) thoughts += t;
    o.onThought?.(t);
  };
  return {
    step,
    thought,
    /** First words of the answer: thinking is over. */
    answered() {
      if (answeredAt) return;
      answeredAt = Date.now();
      if (steps.some((x) => x.id === THINK_STEP)) step({ id: THINK_STEP, label: "Thought it through", status: "done", detail: `${((answeredAt - startedAt) / 1000).toFixed(1)}s` });
    },
    meta(): MessageMeta["thinking"] {
      // Anything still marked running when the reply ends is finished (or stopped).
      const done = steps.map((x) => (x.status === "running" ? { ...x, status: "done" as const } : x));
      if (!done.length && !thoughts.trim()) return undefined;
      return { steps: done, thoughts: thoughts.trim() || undefined, ms: (answeredAt || Date.now()) - startedAt };
    },
  };
}

// Per-chat perceptual dHash memory so visually identical images on different URLs never repeat across turns.
const chatVisualFingerprints = new Map<string, Set<bigint>>();

function getChatFingerprints(chatId: string): Set<bigint> {
  let set = chatVisualFingerprints.get(chatId);
  if (!set) {
    if (chatVisualFingerprints.size > 200) chatVisualFingerprints.clear();
    set = new Set<bigint>();
    chatVisualFingerprints.set(chatId, set);
  }
  return set;
}

async function scrapeForChat(
  query: string,
  signal?: AbortSignal,
  safe: Awaited<ReturnType<typeof safeSearchFor>> = "off",
  selection?: { chatId?: string; seed?: number | string; excludeUrls?: Iterable<string>; minDesired?: number }
): Promise<ScrapedImage[]> {
  if (process.env.SENKO_DISABLE_IMAGE_SCRAPE === "1") return [];
  try {
    const deadline = AbortSignal.timeout(12_000);
    const sig = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const found = (await searchMultiEngineImages(query, 1, STORED_IMAGES, sig, safe, selection)).images;
    // Only links that really serve a picture (HTTP 200 + image) reach the chat.
    let reachable = await onlyReachableImages(found, signal, { budgetMs: 6_000 });
    // If the user explicitly asked for a larger set (e.g. 20) and page 1 came up short,
    // top up from pages 2-3 while excluding everything already seen (collapsed across CDN mirrors).
    const minDesired = selection?.minDesired ?? 0;
    const dedupKeys = new Set(reachable.map((img) => canonicalImageKey(img.url)));
    for (let nextPage = 2; nextPage <= 3 && minDesired > reachable.length && !signal?.aborted; nextPage++) {
      const seenUrls = new Set<string>([
        ...(selection?.excludeUrls ?? []),
        ...reachable.map((img) => img.url),
      ]);
      const nextDeadline = AbortSignal.timeout(8_000);
      const nextSig = signal ? AbortSignal.any([signal, nextDeadline]) : nextDeadline;
      const more = (await searchMultiEngineImages(query, nextPage, STORED_IMAGES, nextSig, safe, {
        seed: selection?.seed !== undefined ? `${selection.seed}:p${nextPage}` : undefined,
        excludeUrls: seenUrls,
      })).images;
      const moreReachable = await onlyReachableImages(more, signal, { budgetMs: 4_500 });
      for (const img of moreReachable) {
        const key = canonicalImageKey(img.url);
        if (!dedupKeys.has(key)) {
          dedupKeys.add(key);
          reachable.push(img);
        }
      }
    }
    // Visual perceptual deduplication (64-bit dHash) removes identical photos/GIFs hosted on different URLs
    // and filters out tiny (< 160px) logos/icons.
    const priorFps = selection?.chatId ? getChatFingerprints(selection.chatId) : undefined;
    const deduped = await deduplicateVisualImages(reachable, signal, {
      targetCount: Math.max(8, minDesired),
      budgetMs: 5_000,
      priorFingerprints: priorFps,
    });
    if (priorFps) {
      for (const fp of deduped.fingerprints) priorFps.add(fp);
    }
    return deduped.images;
  } catch {
    return [];
  }
}

export async function reply(opts: ReplyOptions): Promise<StoredMessage> {
  const trace = traceReply(opts);
  // Steps and thoughts go to the browser and into the saved message.
  const o: ReplyOptions = { ...opts, voiceDurationSeconds: opts.voiceDurationSeconds ?? suggestedVoiceSeconds(opts.content), onMiniAgentStep: trace.step, onThought: trace.thought };
  const userMessageId = await addMessage(o.chatId, "user", o.content, o.imageIds || [], o.agentAction ? { agentAction: o.agentAction } : {});
  await maybeTitle(o.chatId, o.content || "Image", o.provider);
  const assistantMessageId = newId("m_");

  // Earlier turns tell us who "her" / "him" / "them" refers to in follow-ups.
  const storedHistory = await getMessages(o.chatId);
  const subject = lastSubject(storedHistory.slice(0, -1));
  const lastImageQuery = [...storedHistory.slice(0, -1)].reverse().find((m) => m.meta?.imageQuery)?.meta?.imageQuery;
  // Unique per-reply seed + exclude images already shown in this chat so every reply feels fresh.
  const priorImageUrls = storedHistory.flatMap((m) => m.meta?.scrapedImages?.map((img) => img.url) ?? []);
  const imageSelection = { chatId: o.chatId, seed: assistantMessageId, excludeUrls: priorImageUrls };

  // "send me a voice message" / "say that out loud": the reply is spoken in Senko's voice.
  const lastReply = [...storedHistory.slice(0, -1)].reverse().find((m) => m.role === "assistant" && m.content.trim() && !m.meta?.error);
  const voiceAsk = o.imageIds?.length || o.simulateFail?.length ? null : detectVoiceRequest(o.content, !!lastReply);
  const writeStartedAt = Date.now();
  if (voiceAsk) o.onVoiceProgress?.({ phase: "preparing", completed: 0, total: 0, message: "Writing the narration" });
  if (voiceAsk?.mode === "repeat" && lastReply) {
    // Her last reply, as it was, now spoken: no new text to write.
    o.onStart?.({ userMessageId, assistantMessageId });
    trace.answered();
    const meta: MessageMeta = {};
    const spoken = speechText(lastReply.content);
    const voice = await recordVoice(o, spoken, lastReply.meta?.mood);
    const content = spoken;
    if (voice.meta) meta.voice = voice.meta;
    if (voice.failure) meta.voiceError = voice.failure;
    if (voice.production) meta.voiceProduction = voice.production;
    if (lastReply.meta?.mood) meta.mood = lastReply.meta.mood;
    meta.thinking = trace.meta();
    await addMessage(o.chatId, "assistant", content, [], meta, assistantMessageId, userMessageId);
    return { id: assistantMessageId, role: "assistant", content, imageIds: [], meta, createdAt: new Date().toISOString() };
  }

  // "search X" / "top 20 sites for X" / "fnf hentai": a real web search, shown as a results card.
  // "send me a manga of X": the in-chat reader (pick a site, pick from its top 20, read every page).
  if (!o.imageIds?.length && !o.simulateFail?.length && !voiceAsk && !detectImageIntentQuery(o.content) && !detectImageFollowUp(o.content, lastImageQuery)) {
    const safe = await safeSearchFor(o.ownerId).catch(() => "off" as const);
    const fail = (what: string) => (e: unknown) => ({
      content: `I couldn't ${what} (${e instanceof Error ? e.message : String(e)}). Try again?`,
      meta: {} as MessageMeta,
    });
    // "send me an embed of example.com" / "embed the new sml video": find the page, embed it live.
    // Follow-ups are read against what the chat just did: "now a random hentai website" after an
    // embed is another embed, "embed the 2nd one" points at a result already on screen.
    let turn: { content: string; meta: MessageMeta } | null = o.discoveryAction
      ? await discoveryTurn(o.content, storedHistory.slice(0, -1), safe, o.onMiniAgentStep!, {
          chatId: o.chatId,
          provider: o.provider,
          signal: o.signal,
          agentAction: o.discoveryAction,
        }).catch(fail("continue that discovery task"))
      : await embedTurn(o.content, {
          safe,
          step: o.onMiniAgentStep!,
          signal: o.signal,
          chatId: o.chatId,
          ownerId: o.ownerId,
          follow: followContext(storedHistory.slice(0, -1)),
        }).catch(fail("embed that"));
    if (!turn) {
      turn = await discoveryTurn(o.content, storedHistory.slice(0, -1), safe, o.onMiniAgentStep!, {
        chatId: o.chatId,
        provider: o.provider,
        signal: o.signal,
      }).catch(fail("run discovery"));
    }
    if (!turn) turn = await comicTurn(o.content, storedHistory.slice(0, -1), safe, o.onMiniAgentStep!, o.signal, o.agentAction).catch(fail("load that from the site"));
    if (!turn) turn = await searchTurn(o.content, safe, o.onMiniAgentStep!, { chatId: o.chatId, signal: o.signal }).catch(fail("finish the search"));
    if (turn) {
      o.onStart?.({ userMessageId, assistantMessageId });
      trace.answered();
      const meta: MessageMeta = { ...turn.meta, thinking: trace.meta() };
      if (o.signal?.aborted) meta.interrupted = true;
      await addMessage(o.chatId, "assistant", turn.content, [], meta, assistantMessageId, userMessageId);
      return { id: assistantMessageId, role: "assistant", content: turn.content, imageIds: [], meta, createdAt: new Date().toISOString() };
    }
  }
  const detected = o.imageIds?.length ? undefined : detectCollageRequest(o.content);
  const resolved = detected ? resolveSubject(detected.query, subject) : undefined;
  const collage = detected && resolved
    ? { ...detected, query: resolved.label, searchQuery: detected.adultWord ? `${resolved.query} ${detected.adultWord}` : resolved.query }
    : undefined;
  if (collage) {
    o.onStart?.({ userMessageId, assistantMessageId });
    const safe = await safeSearchFor(o.ownerId).catch(() => "off" as const);
    // Adult collages are allowed, except of minors or real people (content-policy.ts).
    if (collage.adultWord) {
      if (safe !== "off") {
        const content = `SafeSearch is set to ${safe}, so I can't make adult collages. You can turn it off in Settings.`;
        await addMessage(o.chatId, "assistant", content, [], {}, assistantMessageId, userMessageId);
        return { id: assistantMessageId, role: "assistant", content, imageIds: [], meta: {}, createdAt: new Date().toISOString() };
      }
      o.onMiniAgentStep?.({ id: 0, label: `Checking who "${collage.query}" is`, status: "running" });
      const check = await checkAdultImageRequest(`${collage.adultWord} ${collage.query}`, (name) => buildEntityDossier(name, o.signal));
      o.onMiniAgentStep?.({ id: 0, label: check.allowed ? `Checked ${check.subject || collage.query}` : "Not allowed", status: check.allowed ? "done" : "error" });
      if (!check.allowed) {
        const content = check.reason || "I can't make that collage.";
        await addMessage(o.chatId, "assistant", content, [], {}, assistantMessageId, userMessageId);
        return { id: assistantMessageId, role: "assistant", content, imageIds: [], meta: {}, createdAt: new Date().toISOString() };
      }
    }
    o.onMiniAgentStep?.({ id: 1, label: `Finding images of ${collage.query}`, status: "running" });
    const images = await scrapeForChat(collage.searchQuery, o.signal, safe, imageSelection);
    const items: { title: string; imageUrl: string; sourceUrl?: string; width: number; height: number }[] = [];
    const verifyDeadline = AbortSignal.timeout(16_000);
    const signal = o.signal ? AbortSignal.any([o.signal, verifyDeadline]) : verifyDeadline;
    const label = "Checking and preparing images";
    o.onMiniAgentStep?.({ id: 1, label: `Finding images of ${collage.query}`, status: images.length ? "done" : "error" });
    if (images.length) o.onMiniAgentStep?.({ id: 2, label, status: "running" });
    let layout = collage.layout;
    const galleryContent = () => {
      const gallery = { type: "gallery", curated: true, title: collage.query, cols: collage.cols, layout, items };
      return "```ui\n" + JSON.stringify(gallery) + "\n```";
    };
    for await (const batch of verifyGalleryImages(collage.query, images, Math.min(collage.count, 30), signal)) {
      if (o.signal?.aborted) break;
      const saved = await Promise.allSettled(batch.map(async ({ candidate, data, width, height }) => ({
        title: candidate.alt.slice(0, 180) || collage.query,
        imageUrl: `/api/uploads/${await saveImage(o.ownerId, "image/webp", data)}`,
        sourceUrl: candidate.source || candidate.url,
        width,
        height,
      })));
      for (const result of saved) if (result.status === "fulfilled") items.push(result.value);
      if (items.length && !o.signal?.aborted) {
        if (layout === "auto") {
          const ratios = items.map(({ width, height }) => width / height);
          layout = Math.max(...ratios) - Math.min(...ratios) > 0.45 ? "masonry" : "grid";
        }
        o.onPreview?.(galleryContent());
      }
    }
    const stopped = o.signal?.aborted;
    if (images.length) o.onMiniAgentStep?.({ id: 2, label, status: !stopped && items.length ? "done" : "error" });
    const summary = items.length < collage.count ? `\n\n${items.length} of ${collage.count} requested images were usable.` : "";
    const content = items.length ? galleryContent() + summary
      : stopped ? "Stopped the image search." : "I couldn’t verify any usable images for this gallery. Try a more specific search.";
    const meta: MessageMeta = stopped ? { interrupted: true } : {};
    trace.answered();
    meta.thinking = trace.meta();
    await addMessage(o.chatId, "assistant", content, [], meta, assistantMessageId, userMessageId);
    return { id: assistantMessageId, role: "assistant", content, imageIds: [], meta, createdAt: new Date().toISOString() };
  }

  let text = "";
  const meta: MessageMeta = {};
  let discussSubject: string | null = null;
  let discussDossier: EntityDossier | null = null;

  // Build requests go to a coding job in the chat's workspace (decided here, not by the model).
  const chatHasProject = storedHistory.some((m) => m.meta?.codeTask);
  // A voice message is spoken words: no generated UI cards or coding jobs.
  const composedUI = !voiceAsk && wantsGeneratedUI(o.content);
  const codeJob = !voiceAsk && !composedUI && !o.imageIds?.length && wantsCodeJob(o.content, chatHasProject);
  // Location questions get a map card without the user having to ask for "a ui".
  const placesAsk = !codeJob && !voiceAsk && wantsPlaces(o.content);

  // Image requests ("show me pics of X") and follow-ups ("20 of them not just 4", "more") scrape every engine in parallel with the reply.
  const askedImages = o.imageIds?.length || composedUI || codeJob || voiceAsk
    ? undefined
    : detectImageIntentQuery(o.content) || detectImageFollowUp(o.content, lastImageQuery);
  const requestedImageCount = askedImages ? extractRequestedImageCount(o.content) : undefined;
  // Same rules as collages: adult images follow SafeSearch and never show minors or real people.
  const imageSafe = askedImages ? await safeSearchFor(o.ownerId).catch(() => "off" as const) : "off";
  let imageQuery = askedImages ? resolveSubject(askedImages, subject).query : undefined;
  let imageBlocked = "";
  if (imageQuery && (ADULT_IMAGE_QUERY.test(o.content) || ADULT_IMAGE_QUERY.test(imageQuery))) {
    const adultWord = (ADULT_IMAGE_QUERY.exec(o.content) || ADULT_IMAGE_QUERY.exec(imageQuery))![1];
    if (imageSafe !== "off") imageBlocked = `SafeSearch is set to ${imageSafe}; adult images are filtered. It can be turned off in Settings.`;
    else {
      const check = await checkAdultImageRequest(`${adultWord} ${imageQuery}`, (name) => buildEntityDossier(name, o.signal));
      if (!check.allowed) { imageBlocked = check.reason || "That image request isn't allowed."; imageQuery = undefined; }
      else if (!ADULT_IMAGE_QUERY.test(imageQuery)) imageQuery = `${imageQuery} ${adultWord}`;
    }
  }
  let imagesJob: Promise<ScrapedImage[]> | null = null;
  // "5 of Anya, then 5 of Becky": each set is searched on its own and laid out in its own section.
  const imageGroups: ImageGroup[] | undefined = imageQuery && !imageBlocked && !ADULT_IMAGE_QUERY.test(o.content) ? parseImageGroups(o.content) : undefined;
  let groupSlices: { group: ImageGroup; start: number; length: number }[] = [];
  if (imageQuery && imageGroups) {
    const groupQuery = imageGroups.map((g) => g.label).join(" and ");
    imageQuery = groupQuery;
    imagesJob = Promise.all(imageGroups.map((g, i) => scrapeForChat(g.query, o.signal, imageSafe, { ...imageSelection, seed: `${assistantMessageId}:${i}`, minDesired: g.count ?? 4 }).catch(() => [] as ScrapedImage[])))
      .then((sets) => {
        const seen = new Set<string>();
        const all: ScrapedImage[] = [];
        groupSlices = sets.map((set, i) => {
          const start = all.length;
          for (const img of set) {
            if (seen.has(img.url)) continue;
            seen.add(img.url);
            // Name the set in the alt text so each section's slots match its own pictures.
            all.push({ ...img, alt: `${imageGroups[i].label}${img.alt ? ` - ${img.alt}` : ""}` });
          }
          return { group: imageGroups[i], start, length: all.length - start };
        });
        const stored = all.slice(0, STORED_IMAGES);
        if (stored.length) o.onImages?.({ query: groupQuery, images: stored });
        return stored;
      });
  } else if (imageQuery) {
    const query = imageQuery;
    imagesJob = scrapeForChat(query, o.signal, imageSafe, { ...imageSelection, minDesired: requestedImageCount }).then((images) => {
      if (images.length) o.onImages?.({ query, images: images.slice(0, STORED_IMAGES) });
      return images;
    });
  }

  try {
    const history = await toLlmHistory(o.ownerId, storedHistory);

    // A live browser for this chat + a question about "this page" -> attach the page.
    let pageNote = "";
    const live = sessions.get(o.chatId);
    if (live?.isActive()) {
      const about = ABOUT_PAGE.test(o.content);
      const ctx = await live.pageContext(about).catch(() => null);
      if (ctx) {
        pageNote = `LIVE BROWSER PAGE (the agent browser for this chat):\nURL: ${ctx.url}\nTitle: ${ctx.title}\nTabs: ${ctx.tabs}\nPage text (excerpt):\n${about ? ctx.text : ctx.text.slice(0, 600)}`;
        if (ctx.screenshot) {
          const last = history[history.length - 1];
          if (last?.role === "user") last.images = [...(last.images || []), { mime: "image/jpeg", data: ctx.screenshot }];
        }
      }
    }
    if (imageBlocked) {
      pageNote = [pageNote, `IMAGE REQUEST NOT FULFILLED: ${imageBlocked} Tell the user this in one short sentence, without lecturing, and offer something close that is fine.`].filter(Boolean).join("\n\n");
    }
    if (imageQuery && imageGroups) {
      pageNote = [
        pageNote,
        `IMAGE RESULTS: the user asked for separate image sets: ${imageGroups.map((g) => `${g.label}${g.count ? ` (${g.count} images)` : ""}`).join("; ")}. The app searches each set separately and lays them out itself in labeled sections with exactly the requested number of images. Write only a short, friendly reply (one to three sentences) about the subjects. Do NOT write any chat-layout block, image nodes, headings or captions, and don't describe pictures you can't see.`,
      ].filter(Boolean).join("\n\n");
    } else if (imageQuery) {
      const countGuidance = requestedImageCount
        ? `The user explicitly requested ${requestedImageCount} images. Emit ALL ${requestedImageCount} image nodes using zero-based indexes 0 through ${requestedImageCount - 1} in a responsive multi-column grid (columns: ${requestedImageCount >= 9 ? 3 : 2}, gap: 10, aspect: "natural"). Do NOT cap at 4, do NOT claim the fetcher caps at 4, and do NOT tell the user to ask for another batch.`
        : `The fetcher returns a large pool (not capped at 4): use available image indexes 0 through 11 (or up to 24 when the user wants a larger set). Never claim the fetcher caps at 4.`;
      pageNote = [
        pageNote,
        `IMAGE RESULTS: the app is fetching images using this broad request: "${imageQuery}". This is an image request, not a web-results request: do not produce search-result lists, source cards, or action tags. Interpret the user's complete request and fulfill each part. Design a responsive chat-layout around the subject and requested content; decide its structure, hierarchy, grouping, proportions, and prose yourself for this turn. ${countGuidance} Animated GIFs and WebPs play directly in chat (never claim they are stills). Omit fake captions describing pixels you cannot see; keep any captions brief and factual. For any imageQuery fallback, keep the user's exact subject and qualifiers (omitting quantity words like "about 20"). If the user asks who or what the subject is, include a clear, accurate explanation alongside relevant images. Do not use a fixed template or thumbnail strip. Use supported chat-layout types and properties; don't invent image URLs or add an [[images: ...]] tag.`,
      ]
        .filter(Boolean)
        .join("\n\n");
    }

    if (codeJob) {
      pageNote = [
        pageNote,
        `CODING JOB: a coding agent is starting right now to build this in the workspace${chatHasProject ? " (it continues the existing project)" : ""}. Reply in 1-2 friendly sentences saying what you'll build and the stack. Do NOT write any code or code blocks, don't claim anything is done or tested, and end with [[code: <the full, detailed build request>]] on its own line.`,
      ]
        .filter(Boolean)
        .join("\n\n");
    }

    if (placesAsk) pageNote = [pageNote, PLACES_NOTE].filter(Boolean).join("\n\n");

    // "do you like Chara from Undertale": research the subject, then answer with a visual layout.
    discussSubject = !codeJob && !composedUI && !placesAsk && !imageQuery && !o.imageIds?.length ? discussionSubject(o.content) : null;

    const wantsLiveWeb = !codeJob && !composedUI && !placesAsk && !imageQuery && !discussSubject && !o.imageIds?.length && !o.simulateFail?.length && needsLiveWebGrounding(o.content);

    // The plan for this reply, as decided above (first line of the "Thinking" dropdown).
    const plan = codeJob ? "A build request: handing it to the coding agent in the workspace"
      : composedUI ? "An interactive UI request: researching the subject and designing the layout"
      : placesAsk ? "About real places: I'll find exact locations and show them on a map"
      : imageQuery ? `An image request: searching for "${imageQuery}"`
      : discussSubject ? `About ${discussSubject}: researching it, then answering with pictures and analysis`
      : wantsLiveWeb ? "A time-sensitive question: checking live web sources for the latest info"
      : o.imageIds?.length ? "Looking at the image(s) you attached"
      : "A conversational reply";
    o.onMiniAgentStep?.({ id: 50, label: "Understood your message", status: "done", detail: plan });

    if (discussSubject) {
      const query = subjectSearchQuery(discussSubject);
      o.onMiniAgentStep?.({ id: 0, label: `Researching "${query}"`, status: "running" });
      const sig = o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000);
      discussDossier = await buildEntityDossier(query, sig).catch(() => null);
      o.onMiniAgentStep?.({ id: 0, label: discussDossier ? `Researched ${discussDossier.title}` : `No sources found for "${query}"`, status: "done",
        detail: discussDossier ? `${discussDossier.facts.length} facts, ${discussDossier.images.length} images` : undefined, url: discussDossier?.sources[0]?.url });
      pageNote = [pageNote, visualAnswerNote(discussSubject), discussDossier ? dossierPrompt(discussDossier) : ""].filter(Boolean).join("\n\n");
    }

    const groundingSafe = !codeJob && !o.simulateFail?.length ? await safeSearchFor(o.ownerId).catch(() => "moderate" as const) : "moderate" as const;
    const groundingNote = codeJob || o.simulateFail?.length
      ? ""
      : await gatherLiveGroundingNote(o.content, o.signal, o.onMiniAgentStep, { composedUI, safe: groundingSafe }).catch(() => "");
    if (groundingNote) {
      pageNote = [pageNote, groundingNote].filter(Boolean).join("\n\n");
    }

    // "who is X ... make the ui": research the subject for real (Wikipedia + Fandom wiki)
    // so the UI is written from sources, with real images, instead of from memory.
    let dossier: EntityDossier | null = null;
    if (composedUI && !codeJob) {
      const entityQuery = extractEntityQuery(o.content);
      if (entityQuery) {
        o.onMiniAgentStep?.({ id: 0, label: `Researching "${entityQuery}"`, status: "running" });
        dossier = await buildEntityDossier(entityQuery, o.signal).catch(() => null);
        if (dossier) {
          o.onMiniAgentStep?.({ id: 0, label: `Researched ${dossier.title}`, status: "done",
            detail: `${dossier.facts.length} facts, ${dossier.images.length} images, ${dossier.sources.length} sources`, url: dossier.sources[0]?.url });
          pageNote = [pageNote, dossierPrompt(dossier)].filter(Boolean).join("\n\n");
        } else {
          const entityNote = await gatherEntityGroundingNote(entityQuery, o.signal, o.onMiniAgentStep).catch(() => "");
          if (entityNote) pageNote = [pageNote, entityNote].filter(Boolean).join("\n\n");
        }
      }
    }

    // Told up front, so the words are written to be heard (no markdown, links or cards).
    const requestedSeconds = o.voiceDurationSeconds ?? voiceLimits().defaultSeconds;
    const story = !!suggestedVoiceSeconds(o.content);
    const minWords = story && requestedSeconds >= 60 ? Math.min(750, Math.floor(requestedSeconds * 1.25)) : 0;
    const maxWords = Math.max(5, Math.min(2400, Math.floor(requestedSeconds * (story ? 2.2 : 1.6))));
    const extra = [voiceAsk ? `${VOICE_REPLY_NOTE}\nSPEAKING BUDGET: write ${minWords ? `between ${minWords} and` : "at most"} ${maxWords} words for a ${requestedSeconds}-second maximum, including pauses. Use ${requestedSeconds <= 5 ? "one short sentence" : story && requestedSeconds >= 60 ? "multiple rich, unhurried paragraphs with atmospheric scene-setting, believable character chemistry, natural back-and-forth dialogue, and an earned emotional resolution; take earnest time so the story genuinely makes sense and feels like a real episode, never a rushed summary" : "two or three connected sentences"}. Keep the requested topic coherent. Never exceed ${voiceLimits().maxChars} characters.` : "", pageNote].filter(Boolean).join("\n\n");
    const [system, compactSystem] = await Promise.all([
      chatSystemPrompt(o.ownerId, extra, { timeZone: o.timeZone, spoken: !!voiceAsk }),
      chatSystemPrompt(o.ownerId, extra, { compact: true, timeZone: o.timeZone, spoken: !!voiceAsk }),
    ]);
    const messages: LlmMessage[] = [{ role: "system", content: system }, ...history];
    // Think deeply for stories so the plot, character motivation, and pacing make real sense.
    const thinking = story && voiceAsk ? "medium" as const : wantsDeepThinking(o.content, { visual: !!discussSubject, places: placesAsk, composedUI, attachments: !!o.imageIds?.length }) ? "low" as const : "off" as const;
    o.onMiniAgentStep?.({ id: THINK_STEP, label: "Thinking", status: "running" });
    // compactSystem lets the LLM layer shrink long chats to fit each provider instead of failing.
    if (composedUI) {
      o.onStart?.({ userMessageId, assistantMessageId });
      // A focused designer prompt (not the whole chat persona) keeps small models on task.
      const uiSystem = [DYNAMIC_UI_SYSTEM, `Current date: ${new Date().toISOString().slice(0, 10)}.`, pageNote].filter(Boolean).join("\n\n");
      const uiMessages: LlmMessage[] = [{ role: "system", content: uiSystem }, ...history.slice(-6)];
      const generated = await generateComposedUI(uiMessages, { provider: o.provider, signal: o.signal, simulateFail: o.simulateFail, dossier, onThought: o.onThought, thinking,
        storeImage: o.simulateFail?.length ? undefined : (data) => saveImage(o.ownerId, "image/webp", data).then((id) => `/api/uploads/${id}`),
        onEnrich: (phase, stats) => o.onMiniAgentStep?.({ id: 2, label: phase === "images" ? "Verifying images" : `Verified ${stats.images} images`, status: phase === "images" ? "running" : "done",
          detail: stats.droppedFacts.length ? `Removed ${stats.droppedFacts.length} unsupported claim(s)` : undefined }),
        onPhase: (repair, issues) => o.onMiniAgentStep?.({ id: 1, label: repair ? "Repairing UI component format" : "Composing interactive UI", status: "running", detail: issues?.join(" ") }) });
      Object.assign(meta, { provider: generated.provider, providerLabel: generated.providerLabel, model: generated.model });
      trace.answered();
      text = generated.text;
      o.onPreview?.(text);
      o.onMiniAgentStep?.({ id: 1, label: "UI component schema validated", status: "done", detail: `${generated.nodeCount} component tree(s), ${generated.inferenceRequests} inference requests. Browser rendering is checked separately.` });
    } else if (voiceAsk && story) {
      o.onStart?.({ userMessageId, assistantMessageId });
      o.onMiniAgentStep?.({ id: WRITE_STEP, label: "Writing the story", status: "running" });
      let reportedWords = 0;
      // The narration is the script for the recording. It's shown as a transcript under the
      // player, so it is never streamed in as if the text were the finished answer.
      const drafted = await writeVoiceStory({
        messages, provider: o.provider, signal: o.signal, simulateFail: o.simulateFail, compactSystem, minWords, maxWords, onThought: o.onThought,
        onWait: (ms) => o.onVoiceProgress?.({ phase: "preparing", completed: 0, total: 0, message: `Waiting for a model's rate limit (about ${Math.ceil(ms / 1000)}s)` }),
        onWords: (words) => {
          if (words - reportedWords < 25) return;
          reportedWords = words;
          o.onVoiceProgress?.({ phase: "preparing", completed: 0, total: 0, message: `Writing the narration · ${words} words` });
        },
      });
      text = drafted.text;
      Object.assign(meta, { provider: drafted.provider, providerLabel: drafted.providerLabel, model: drafted.model });
      trace.answered();
      o.onMiniAgentStep?.({ id: WRITE_STEP, label: "Wrote the story", status: "done", detail: drafted.providerLabel ? `${drafted.providerLabel} · ${drafted.model}` : undefined });
    } else {
      const opened = await openStream(messages, { provider: o.provider, signal: o.signal, simulateFail: o.simulateFail, compactSystem, onThought: o.onThought, thinking });
      Object.assign(meta, { provider: opened.provider, providerLabel: opened.providerLabel, model: opened.model });
      o.onStart?.({ userMessageId, assistantMessageId, provider: opened.provider, providerLabel: opened.providerLabel, model: opened.model });
      for await (const chunk of opened.stream) {
        if (!text) {
          trace.answered();
          o.onMiniAgentStep?.({ id: WRITE_STEP, label: "Writing the reply", status: "running", detail: opened.providerLabel ? `${opened.providerLabel} · ${opened.model}` : undefined });
        }
        text += chunk;
        // Voice drafts are validated before publication; a model disclaimer or
        // overlong story must not appear as the final response while TTS runs.
        if (!voiceAsk) o.onDelta?.(chunk);
      }
      if (text) o.onMiniAgentStep?.({ id: WRITE_STEP, label: "Wrote the reply", status: "done", detail: opened.providerLabel ? `${opened.providerLabel} · ${opened.model}` : undefined });
    }
    if (imageQuery && imageGroups) {
      // The model only writes the words; every set gets its own heading and exactly its count.
      const fetched = imagesJob ? await imagesJob.catch(() => [] as ScrapedImage[]) : [];
      text = injectFallbackChatLayout(proseOf(text), buildImageGroupsLayout(groupSlices, fetched.length));
      o.onPreview?.(text);
      o.onMiniAgentStep?.({ id: WRITE_STEP + 1, label: "Arranged the image sets", status: "done",
        detail: groupSlices.map((g) => `${g.group.label}: ${Math.min(g.length, g.group.count ?? 4)}${g.group.count && g.length < g.group.count ? ` of ${g.group.count} found` : ""}`).join(", ") });
    } else if (imageQuery && !hasChatLayoutImages(splitChatLayouts(text))) {
      const correction = `The image-search reply is missing its visual composition. Rewrite it to follow the user's complete request, with at least one valid \u0060\u0060\u0060chat-layout JSON block containing relevant image nodes. Choose a fresh arrangement and concise subject-only imageQuery fallbacks from the user's request. Preserve useful facts and text from the draft.\n\nDRAFT:\n${text}`;
      o.onMiniAgentStep?.({ id: WRITE_STEP + 1, label: "Designing the image layout", status: "running" });
      let composed = "";
      let repairedMeta: { provider?: string; providerLabel?: string; model?: string } | null = null;
      try {
        const repaired = await openStream([...messages, { role: "assistant", content: text }, { role: "user", content: correction }], {
          provider: o.provider, signal: o.signal, simulateFail: o.simulateFail,
          compactSystem: `${compactSystem}\n\n${pageNote}`, thinking: "low", maxTokens: 6000,
        });
        repairedMeta = { provider: repaired.provider, providerLabel: repaired.providerLabel, model: repaired.model };
        for await (const chunk of repaired.stream) composed += chunk;
      } catch {
        // Fall through to deterministic image grid fallback if the repair request fails.
      }
      if (hasChatLayoutImages(splitChatLayouts(composed))) {
        text = composed;
        if (repairedMeta) Object.assign(meta, repairedMeta);
        o.onPreview?.(text);
        o.onMiniAgentStep?.({ id: WRITE_STEP + 1, label: "Designed the image layout", status: "done" });
      } else {
        const fetched = imagesJob ? await imagesJob.catch(() => []) : [];
        const fallbackNode = buildFallbackImageLayout(imageQuery, fetched, requestedImageCount ?? 4);
        text = injectFallbackChatLayout(text, fallbackNode);
        o.onPreview?.(text);
        o.onMiniAgentStep?.({ id: WRITE_STEP + 1, label: "Designed the image layout", status: "done", detail: "Arranged fetched images automatically" });
      }
    }
    // If the user explicitly asked for N images (e.g. "20 of them") and the model still under-delivered,
    // replace the short layout with a full responsive grid using the actual fetched results.
    if (imageQuery && !imageGroups && requestedImageCount) {
      const emitted = countChatLayoutImages(splitChatLayouts(text));
      const fetched = imagesJob ? await imagesJob.catch(() => []) : [];
      const achievable = Math.min(requestedImageCount, fetched.length);
      if (achievable > emitted) {
        const fullGrid = buildFallbackImageLayout(imageQuery, fetched, achievable);
        const proseOnly = splitChatLayouts(text)
          .filter((s): s is { kind: "prose"; text: string } => s.kind === "prose")
          .map((s) => s.text.trim())
          .filter(Boolean)
          .join("\n\n");
        text = injectFallbackChatLayout(proseOnly, fullGrid);
        o.onPreview?.(text);
      }
    }
    if (!text.trim()) throw new Error("The AI returned an empty reply. Try again.");
    if (voiceAsk && !o.signal?.aborted) {
      text = await prepareSpokenReply(
        text,
        // A story may run slightly long; a rewrite would cost more than the extra seconds of audio.
        story ? Math.min(Math.ceil(maxWords * 1.15), Math.floor(requestedSeconds * 2.4)) : maxWords,
        voiceLimits().maxChars,
        async (issue) => {
          o.onMiniAgentStep?.({ id: WRITE_STEP, label: "Rewriting spoken transcript", status: "running", detail: issue });
          const correction = `${extra}\nREWRITE REQUIRED: ${issue} Answer the user's latest request directly with a complete, coherent spoken transcript that fits between ${minWords || 1} and ${maxWords} words (up to ${voiceLimits().maxChars} characters). Audio is attached by the server. Do not discuss your capabilities or offer a text alternative.`;
          const rewritten = await openStream([{ role: "system", content: `${system}\n\n${correction}` }, ...history], {
            provider: o.provider, signal: o.signal, compactSystem: `${compactSystem}\n\n${correction}`, thinking: story ? "low" : "off", maxTokens: 6000,
          });
          Object.assign(meta, { provider: rewritten.provider, providerLabel: rewritten.providerLabel, model: rewritten.model });
          let result = "";
          for await (const chunk of rewritten.stream) result += chunk;
          return result;
        },
        // The writer already enforced story length. No whole-story rewrite or polish pass here.
        story ? 0 : minWords,
      );
    }
  } catch (e) {
    if (composedUI) o.onMiniAgentStep?.({ id: 1, label: "UI generation did not pass validation", status: "error", detail: e instanceof Error ? e.message : String(e) });
    if (o.signal?.aborted) {
      meta.interrupted = true;
      if (!text) meta.error = "Stopped.";
    } else {
      meta.error = e instanceof Error ? e.message : String(e);
      if (voiceAsk) {
        // Do not publish the rejected draft as a successful text substitute.
        text = "";
        meta.voiceError = { code: "transcript_failed", message: meta.error };
        o.onVoiceProgress?.({ phase: "error", completed: 0, total: 0, message: meta.error });
      }
    }
  }

  // Save whatever we have, even if the browser disconnected mid-reply.
  let clean = await absorbMemories(o.ownerId, text).catch(() => stripMemoryTags(text));
  const status = takeStatusTag(clean);
  clean = status.text;

  // The chat model sometimes draws a card on its own ("who is X"). Research it and swap its
  // guessed image searches for verified, stored pictures before it is saved.
  if (!composedUI && !codeJob && !o.signal?.aborted && !o.simulateFail?.length && /```(?:ui|senko-ui|json-ui)\s*\n/.test(clean)) {
    o.onMiniAgentStep?.({ id: 2, label: "Checking facts and images", status: "running" });
    const enriched = await enrichInlineUI(clean, {
      signal: o.signal,
      research: (name) => buildEntityDossier(name, o.signal),
      dossier: discussDossier,
      // An opinion/analysis reply keeps Senko's take; only hard facts are checked.
      guard: discussSubject ? "facts" : undefined,
      // The answer is already on screen; don't keep it "working" for long on picture checks.
      // Pictures not verified in time are left for the browser to find.
      imageBudgetMs: 12_000,
      storeImage: (data) => saveImage(o.ownerId, "image/webp", data).then((id) => `/api/uploads/${id}`),
    }).catch(() => null);
    if (enriched) {
      clean = enriched.text;
      o.onPreview?.(clean);
      o.onMiniAgentStep?.({ id: 2, label: `Verified ${enriched.stats.images} images`, status: "done",
        detail: enriched.dossier ? `Researched ${enriched.dossier.title}` : undefined });
    }
  }

  // "where is X" should always come with a map, even when the model forgot to draw one.
  if (placesAsk && !o.signal?.aborted && !o.simulateFail?.length && clean && !/"type"\s*:\s*"map"/.test(clean)) {
    const place = singlePlaceQuery(o.content);
    const hit = place ? await geocode(place, { signal: o.signal }).catch(() => null) : null;
    if (hit) {
      const label = hit.name || place!;
      const category = hit.kind ? hit.kind.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : undefined;
      const card = { type: "map", title: label, zoom: 13, markers: [{ label, address: hit.address, category, lat: hit.lat, lng: hit.lng }] };
      clean = `${clean.trimEnd()}\n\n` + "```ui\n" + JSON.stringify(card) + "\n```";
      o.onPreview?.(clean);
    }
  }

  // Sanitize YouTube links: verify IDs via oEmbed, strip dead links, correct wrong titles.
  if (!o.signal?.aborted && clean) {
    const { text: sanitized } = await sanitizeYouTubeInReply(clean, {
      verify: verifyYouTubeVideo,
      signal: o.signal,
    }).catch(() => ({ text: clean }));
    clean = sanitized;
  }
  if (status.mood) meta.mood = status.mood;
  // Big coding work runs as a job in the chat's workspace; the reply only says it started.
  const codeTag = CODE_TAG.exec(clean);
  if (codeTag) {
    meta.codeTask = codeTag[1].trim();
    clean = clean.replace(CODE_TAG, "").trim();
  }
  if (codeJob) {
    meta.codeTask ||= chatHasProject ? `${o.content}\n\n(Continue the existing project in this workspace: read the files first and change them as needed.)` : o.content;
    clean = stripCodeBlocks(clean) || "On it! Building it in the workspace now.";
  }

  // Materialize generated code files into the chat's real Node.js workspace and run
  // autonomous execution/testing when requested.
  if (!o.signal?.aborted && clean && !o.simulateFail?.length) {
    const replyArtifacts = extractCodeArtifacts([{ id: assistantMessageId, role: "assistant", content: clean }]);
    if (replyArtifacts.length > 0 && !meta.codeTask) {
      try {
        if (isExecutableCodingRequest(o.content)) {
          const wf = await runAutonomousCodingWorkflow({
            chatId: o.chatId,
            goal: o.content,
            assistantDraft: replyArtifacts.length > 0 ? clean : undefined,
            provider: o.provider,
            inspectBrowser: false,
            signal: o.signal,
            onStep: (step) =>
              o.onMiniAgentStep?.({
                id: 100 + step.id,
                label: step.label,
                status: step.status,
                detail: step.detail,
                url: step.url,
              }),
          });
          clean = `${wf.sanitizedReply || clean}\n\n${wf.verificationReportMarkdown}`.trim();
          o.onPreview?.(clean);
        } else {
          const ws = new CodingWorkspaceRuntime(o.chatId);
          await materializeReplyFilesToWorkspace(ws, assistantMessageId, clean);
          const check = verifyAndSanitizeCodingClaims(clean, ws.ledger);
          clean = check.sanitizedText;
        }
      } catch {
        /* workspace execution fallback: preserve reply text */
      }
    }
  }
  meta.suggestAgent = AGENT_TAG.test(clean);
  AGENT_TAG.lastIndex = 0;
  const parsed = extractOpenTags(clean.replace(AGENT_TAG, ""));
  clean = parsed.clean;
  if (parsed.actions.length) meta.actions = parsed.actions;

  // The AI can choose the embed tool itself. The site is really opened and checked; the reply
  // only says it's embedded if the card exists, otherwise it says why not.
  const embedAsk = [...clean.matchAll(EMBED_TAG)][0]?.[1];
  clean = clean.replace(EMBED_TAG, "").replace(/\n{3,}/g, "\n\n").trim();
  if (embedAsk && !o.signal?.aborted && !o.simulateFail?.length) {
    const safe = await safeSearchFor(o.ownerId).catch(() => "off" as const);
    let host = embedAsk;
    try { host = new URL(embedAsk).hostname.replace(/^www\./, ""); } catch { /* keep as typed */ }
    const shown = await runEmbedTurn({ asked: host, url: embedAsk }, {
      safe, step: o.onMiniAgentStep!, signal: o.signal, chatId: o.chatId, ownerId: o.ownerId,
    }).catch((e: unknown) => ({ content: `I couldn't embed ${host} (${e instanceof Error ? e.message : String(e)}).`, meta: {} as MessageMeta }));
    if (shown.meta.embed) {
      meta.embed = shown.meta.embed;
      if (shown.meta.videos) meta.videos = shown.meta.videos;
      if (shown.meta.embed.note) clean = `${clean}\n\n_${shown.meta.embed.note}._`.trim();
    } else {
      clean = `${clean}\n\n${shown.content}`.trim();
    }
    o.onPreview?.(clean);
  }

  // The AI can also ask for a gallery itself with [[images: query]].
  const tagged = extractImagesTag(clean);
  clean = tagged.clean;
  let finalQuery = imageQuery;
  if (!imagesJob && tagged.query && !o.signal?.aborted) {
    finalQuery = tagged.query;
    imagesJob = scrapeForChat(tagged.query, o.signal, "off", imageSelection);
  }
  if (imagesJob && finalQuery) {
    const images = await imagesJob.catch(() => [] as ScrapedImage[]);
    if (images.length) {
      meta.scrapedImages = images.slice(0, STORED_IMAGES);
      meta.imageQuery = finalQuery;
    }
  }

  // Voice message: asked for in the message, or chosen by the model with [[voice]] when the
  // wording was unusual ("lemme hear you"). The text stays as the transcript under the player.
  const voiceTag = VOICE_TAG.test(clean);
  if (voiceTag) clean = clean.replace(VOICE_TAG_ALL, "").replace(/\n{3,}/g, "\n\n").trim();
  if ((voiceAsk || voiceTag) && clean && !meta.error && !o.signal?.aborted && !o.simulateFail?.length) {
    const voice = await recordVoice(o, speechText(clean), meta.mood, { provider: meta.providerLabel, model: meta.model, ms: Date.now() - writeStartedAt });
    if (voice.meta) meta.voice = voice.meta;
    if (voice.failure) meta.voiceError = voice.failure;
    if (voice.production) meta.voiceProduction = voice.production;
  }

  meta.thinking = trace.meta();
  await addMessage(o.chatId, "assistant", clean, [], meta, assistantMessageId, userMessageId);
  return { id: assistantMessageId, role: "assistant", content: clean, imageIds: [], meta, createdAt: new Date().toISOString() };
}

/** The words of a reply without its chat-layout blocks. */
function proseOf(text: string): string {
  return splitChatLayouts(text)
    .filter((seg): seg is { kind: "prose"; text: string } => seg.kind === "prose")
    .map((seg) => seg.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

/** One labeled section per requested set, each with exactly its requested count (or all that were found). */
export function buildImageGroupsLayout(slices: { group: ImageGroup; start: number; length: number }[], total: number): ChatLayoutNode {
  return {
    type: "column",
    gap: 16,
    children: slices.map(({ group, start, length }) => {
      const want = group.count ?? 4;
      const shown = Math.min(want, length);
      const images: ChatLayoutNode[] = Array.from({ length: shown }, (_, i) => ({ type: "image", image: start + i, imageQuery: group.label, alt: group.label, aspect: "natural" }));
      const note = shown < want ? ` (found ${shown} of ${want})` : "";
      return {
        type: "column",
        gap: 8,
        children: [
          { type: "text", text: `**${group.label}**${note}` },
          ...(images.length && start + shown <= total ? [{ type: "grid" as const, columns: shown >= 9 ? 3 : shown === 1 ? 1 : shown <= 4 ? 2 : 3, gap: 10, children: images }] : [{ type: "text" as const, text: `I couldn't find pictures of ${group.label} right now.` }]),
        ],
      };
    }),
  };
}

const VOICE_TAG = /\[\[\s*voice\s*\]\]/i;
const VOICE_TAG_ALL = /\[\[\s*voice\s*\]\]/gi;

/**
 * Speak `text` in Senko's voice and store it. Returns the voice meta, or a plain sentence saying
 * why there's no audio (never a player for audio that doesn't exist).
 */
async function recordVoice(o: ReplyOptions, text: string, mood?: string, writer?: VoiceProduction["writer"]): Promise<{ meta?: VoiceMeta; error?: string; failure?: MessageMeta["voiceError"]; production?: VoiceProduction }> {
  const STEP = 60;
  let latest: VoiceProgress = { phase: "queued", completed: 0, total: 0 };
  o.onMiniAgentStep?.({ id: STEP, label: "Directing the performance", status: "running" });
  try {
    if (!text.trim()) throw new Error("the reply has nothing that can be spoken");
    const personality = await personalityFor(o.ownerId).catch(() => undefined);
    // The duration is a writing target, never a reason to skip the recording: the transcript is
    // already written and shown, so a reading, repeat or [[voice]] reply that runs long is simply
    // recorded longer (up to the server maximum) instead of failing before synthesis starts.
    validateVoiceInput(text, fittedVoiceSeconds(text, o.voiceDurationSeconds));
    const production = createProduction(text, writer);
    const result = await runProduction({
      ownerId: o.ownerId, production, request: o.content, mood, personality, provider: o.provider, signal: o.signal,
      onProgress: progress => {
        latest = progress;
        o.onVoiceProgress?.(progress);
      },
    });
    if (result.failure) {
      o.onMiniAgentStep?.({ id: STEP, label: "Couldn't finish the recording", status: "error", detail: result.failure.message });
      return { failure: result.failure, production: result.production, error: result.failure.message };
    }
    o.onMiniAgentStep?.({ id: STEP, label: "Recorded a voice message", status: "done", detail: result.voice?.voice });
    return { meta: result.voice, production: result.production };
  } catch (e) {
    const why = e instanceof VoiceError ? e.message : "Speech generation failed. Please try again later";
    o.onVoiceProgress?.({ ...latest, phase: "error", message: why });
    o.onMiniAgentStep?.({ id: STEP, label: "Couldn't record the voice message", status: "error", detail: why });
    if (!(e instanceof VoiceError)) console.warn("[voice] Recording failed", e);
    return { error: `I couldn't record this as a voice message: ${why.replace(/[.\s]+$/, "")}.`, failure: { code: e instanceof VoiceError ? e.code : "synthesis_failed", message: e instanceof VoiceError ? e.message : "Speech generation failed.", retryAfter: e instanceof VoiceError ? e.retryAfter : undefined } };
  }
}
