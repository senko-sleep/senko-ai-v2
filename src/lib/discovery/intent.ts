import type {
  DiscoveryActionKind,
  DiscoveryItemChoice,
  DiscoverySiteChoice,
  DiscoveryTaskState,
} from "./types";

/**
 * Contextual intent classifier prompt for the universal Discovery Agent.
 * Handles BOTH fresh requests AND conversational follow-ups against active task state
 * (e.g. "on here", "try something darker", "pick one for me", "the second one").
 */
export const DISCOVERY_CLASSIFIER_PROMPT = `You are the contextual intent router for a universal in-chat Discovery Agent.
You receive the user's message and optional active task state from the previous turn.

Classify the user's intent into ONE of:
- "discover": fresh request to find websites/sources and pick something to read, watch, stream, play, listen to, or research (anime, manga, books, movies, games, music, hentai, articles, etc.).
- "select_source": choosing a website/source from the active task.
- "select_item": choosing a specific title/result from the active task.
- "in_app_view": asking to view, read, watch, or open the current content inside the app (e.g. "on here", "right here", "in the app", "open it here", "watch here", "read it here"). NEVER treat "on here" as a search query!
- "auto_pick": asking the agent to choose a source and/or item for them ("pick one", "recommend one", "you choose", "surprise me").
- "refine": refining or narrowing the active discovery task ("something shorter", "in English", "more horror", "only free ones", "different genre").
- "switch_source": asking to try a different website/source.
- "none": ordinary chat, factual question ("what is anime?"), image/photo gallery request, coding request, or unrelated topic.

Return ONLY valid JSON:
{
  "intent": "discover" | "select_source" | "select_item" | "in_app_view" | "auto_pick" | "refine" | "switch_source" | "none",
  "action": "read" | "watch" | "play" | "listen" | "research" | "browse",
  "subject": "clean subject, genre, or title (2-6 words, preserving original intent on follow-ups)",
  "siteSearchQuery": "clean web search query to find real destination websites (never literal filler like 'on here' or 'read a')",
  "itemSearchHint": "clean keywords to find real titles/content on a chosen website",
  "preferInApp": boolean,
  "adult": boolean
}`;

export const DISCOVERY_CURATE_SITES_PROMPT = `You are curating source choices for a universal in-chat Discovery Agent.
Given the user's goal and REAL web search results, pick up to 6 distinct, real destination websites where the user can accomplish their goal. Prefer actual destination platforms over listicle/forum articles when real platforms are present.
Never invent URLs or domains—only select from the provided candidates by exact "id".

Return ONLY valid JSON:
{
  "picks": [
    { "id": "exact candidate id", "name": "Clean Site Name", "blurb": "Concise 1-line description (<= 14 words)", "category": "1-2 word type e.g. Streaming, Reader, Archive, Games, Docs" }
  ]
}`;

export const DISCOVERY_REFORMULATE_QUERY_PROMPT = `A search returned no useful results for a discovery task.
Given the original goal, subject, and previously failed queries, generate 2 better, cleaner, broader web search queries that will find real websites or titles. Never repeat failed queries or include filler words like "on here" or "i wanna".

Return ONLY valid JSON:
{
  "queries": ["query 1", "query 2"]
}`;

const DESIRE_CONSUMPTION =
  /\b(?:i\s+(?:want|wanna|need|would\s+like|'d\s+like|feel\s+like|am\s+trying|trying)\s+(?:to\s+)?|let'?s\s+|help\s+me\s+|can\s+(?:i|we|you\s+help\s+me)\s+)(?:read|watch|stream|play|listen(?:\s+to)?|binge|browse|check\s+out|discover)\b/i;

const FIND_TO_CONSUME =
  /\b(?:find|pick|choose|recommend|suggest|give|get|show)\s+(?:me\s+)?(?:a|an|some|any|good|random)?\s*[^.!?\n]{1,60}\bto\s+(?:read|watch|stream|play|listen\s+to)\b/i;

const DIRECT_RECOMMENDATION =
  /\b(?:recommend|suggest)\s+(?:me\s+)?(?:a|an|some|any|good|popular|random)?\s*[\w][^.!?\n]{0,100}/i;

const EXCLUDE_PATTERNS =
  /\b(?:pics?|pictures?|images?|photos?|wallpapers?|gifs?|collage|gallery|fan\s?art|drawings?|voice\s+message|read\s+(?:this|that|it)\s+out\s+loud|say\s+(?:this|that)\s+out\s+loud|build\s+(?:me\s+)?an?\s+app|code\s+|write\s+(?:a\s+)?(?:script|function|code|story)|embed\s+https?:\/\/)\b/i;

const ADULT_WORD =
  /\b(?:h[\s-]?manga|hentai|porn\w*|xxx|nsfw|r34|rule\s?34|lewds?|smut|ecchi|erotic\w*|doujin(?:shi)?|18\+)\b/i;

/** Phrases where the user means "show/open/read/watch inside this app", NOT a search query! */
const IN_APP_PHRASE =
  /^(?:(?:can\s+(?:i|we)\s+)?(?:read|watch|view|open|play|do|see)\s+(?:it|this|that|one)?\s*)?(?:on\s+here|right\s+here|in\s+here|in\s+(?:the\s+)?app|inside\s+(?:the\s+)?app|here\s+please|here)\s*[.!?]*$/i;

const IN_APP_INLINE = /\b(?:on\s+here|right\s+here|in\s+here|in\s+the\s+app|inside\s+the\s+app)\b/i;

export function isInAppPreference(text: string): boolean {
  const t = text.trim();
  return IN_APP_PHRASE.test(t) || (t.split(/\s+/).length <= 8 && IN_APP_INLINE.test(t));
}

export function looksLikeDiscoveryIntent(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 260 || t.includes("\n")) return false;
  if (EXCLUDE_PATTERNS.test(t)) return false;
  if (/\b(?:embed(?:ded)?\s+ui|all\s+pages|comic\s+reader)\b/i.test(t)) return false;
  return DESIRE_CONSUMPTION.test(t) || FIND_TO_CONSUME.test(t) || DIRECT_RECOMMENDATION.test(t);
}

const VALID_ACTIONS = new Set<DiscoveryActionKind>(["read", "watch", "play", "listen", "research", "browse"]);

export interface ClassifiedDiscoveryIntent {
  intent: "discover" | "select_source" | "select_item" | "in_app_view" | "auto_pick" | "refine" | "switch_source" | "none";
  action: DiscoveryActionKind;
  subject: string;
  siteSearchQuery: string;
  itemSearchHint: string;
  preferInApp: boolean;
  adult: boolean;
}

export function parseClassifiedIntent(
  raw: string,
  originalText: string,
  activeTask?: DiscoveryTaskState
): ClassifiedDiscoveryIntent | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const data = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    const validIntents = new Set([
      "discover",
      "select_source",
      "select_item",
      "in_app_view",
      "auto_pick",
      "refine",
      "switch_source",
      "none",
    ]);
    const intent = typeof data.intent === "string" && validIntents.has(data.intent)
      ? (data.intent as ClassifiedDiscoveryIntent["intent"])
      : "none";
    if (intent === "none") return { intent: "none", action: "browse", subject: "", siteSearchQuery: "", itemSearchHint: "", preferInApp: false, adult: false };

    const rawAction = typeof data.action === "string" ? data.action.trim().toLowerCase() : "";
    const action: DiscoveryActionKind = VALID_ACTIONS.has(rawAction as DiscoveryActionKind)
      ? (rawAction as DiscoveryActionKind)
      : activeTask?.action ?? "browse";

    const subject = (typeof data.subject === "string" && data.subject.trim()
      ? data.subject.trim()
      : activeTask?.subject ?? ""
    ).slice(0, 80);

    if (!subject) return null;

    const siteSearchQuery = (typeof data.siteSearchQuery === "string" && data.siteSearchQuery.trim()
      ? data.siteSearchQuery.trim()
      : activeTask?.siteSearchQuery || `best ${subject} ${action} websites`
    ).slice(0, 140);

    const itemSearchHint = (typeof data.itemSearchHint === "string" && data.itemSearchHint.trim()
      ? data.itemSearchHint.trim()
      : activeTask?.itemSearchHint || `${subject} popular`
    ).slice(0, 120);

    const preferInApp = Boolean(data.preferInApp) || isInAppPreference(originalText) || Boolean(activeTask?.preferInApp);
    const adult = Boolean(data.adult) || ADULT_WORD.test(originalText) || ADULT_WORD.test(subject) || Boolean(activeTask?.adult);

    return { intent, action, subject, siteSearchQuery, itemSearchHint, preferInApp, adult };
  } catch {
    return null;
  }
}

export function fallbackDiscoveryTask(text: string, taskId: string): DiscoveryTaskState | null {
  if (!looksLikeDiscoveryIntent(text)) return null;
  const t = text.trim();
  const preferInApp = IN_APP_INLINE.test(t);
  const cleanedText = t.replace(IN_APP_INLINE, "").replace(/\s+/g, " ").trim();
  const actionMatch = /\b(read|watch|stream|play|listen(?:\s+to)?|binge|browse|research|recommend|suggest|find|discover|open)\b/i.exec(cleanedText);
  const rawAction = actionMatch?.[1]?.toLowerCase() || "browse";
  const action: DiscoveryActionKind = rawAction.startsWith("listen")
    ? "listen"
    : rawAction === "stream" || rawAction === "binge"
      ? "watch"
      : VALID_ACTIONS.has(rawAction as DiscoveryActionKind)
        ? (rawAction as DiscoveryActionKind)
        : "browse";

  let subject = cleanedText
    .replace(/^.*?\b(?:read|watch|stream|play|listen\s+to|listen|binge|browse|research|recommend|suggest|find|discover|open)\b/i, "")
    .replace(/\b(?:to\s+(?:read|watch|stream|play|listen\s+to))\b.*$/i, "")
    .trim()
    .replace(/^(?:me\s+)?(?:a|an|some|any|good|cool|nice|random|new)\s+/i, "")
    .replace(/\s+(?:online|free|for\s+free|right\s+now|rn|please|pls|plz)\s*$/gi, "")
    .replace(/[?!.,:;]+$/g, "")
    .trim();

  // Keep the subject free of conversational articles after extracting the action phrase.
  subject = subject.replace(/^(?:a|an|some|any)\s+/i, "").trim();

  if (!subject) {
    const beforeTo = /\b(?:find|pick|choose|recommend|suggest|give|get|show)\s+(?:me\s+)?(.+?)\s+to\s+(?:read|watch|stream|play|listen)/i.exec(cleanedText);
    subject = (beforeTo?.[1] || "")
      .replace(/^(?:a|an|some|any|good|cool|nice|random|new)\s+/i, "")
      .trim();
  }

  if (!subject || subject.length < 2) return null;
  const adult = ADULT_WORD.test(cleanedText);
  const siteNoun = action === "watch" ? "streaming sites" : action === "read" ? "reading sites" : action === "play" ? "websites" : "sites";
  return {
    taskId,
    originalGoal: t.slice(0, 200),
    action,
    subject: subject.slice(0, 80),
    siteSearchQuery: `best free ${subject} ${siteNoun}`,
    itemSearchHint: `${subject} popular`,
    adult,
    preferInApp,
    failedQueries: [],
    failedDomains: [],
  };
}

const ORDINALS = [
  "first", "second", "third", "fourth", "fifth", "sixth",
  "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth",
];

function extractPickNumber(text: string): number | null {
  const t = text.toLowerCase().trim();
  const m = /^(?:#|no\.?\s*|number\s+|option\s+|site\s+|pick\s+|open\s+|choose\s+)?(\d{1,2})\b/.exec(t)
    || /(?:^|\s)#(\d{1,2})\b/.exec(t);
  if (m) return Number(m[1]) || null;
  const idx = ORDINALS.findIndex((word) => new RegExp(`\\b${word}\\b`).test(t));
  return idx >= 0 ? idx + 1 : null;
}

export function isAutoPickRequest(text: string): boolean {
  return /\b(?:pick\s+(?:one|it|something|anything|a\s+\w+)?\s*(?:for\s+me)?|you\s+(?:pick|choose|decide)|choose\s+(?:one\s+)?for\s+me|recommend\s+one|auto[\s-]?pick|surprise\s+me|random(?:\s+one)?|let\s+(?:the\s+)?agent\s+pick)\b/i.test(
    text.trim()
  );
}

export function isSwitchSiteRequest(text: string): boolean {
  return /\b(?:switch|change|other|another|different|back\s+to)\s+(?:the\s+)?(?:site|website|source|sites|websites)\b|\bgo\s+back\b/i.test(
    text.trim()
  );
}

export function isPickAnotherRequest(text: string): boolean {
  return /\b(?:pick\s+another|another\s+(?:one|title|pick)|different\s+(?:one|title)|show\s+(?:other\s+)?(?:choices|titles|options))\b/i.test(
    text.trim()
  );
}

export function parseSiteSelection(text: string, sites: DiscoverySiteChoice[]): DiscoverySiteChoice | null {
  const t = text.toLowerCase().trim();
  const n = extractPickNumber(t);
  if (n && n <= sites.length) return sites[n - 1];
  for (const s of sites) {
    const name = s.name.toLowerCase();
    const dom = s.domain.toLowerCase().replace(/^www\./, "");
    const base = dom.split(".")[0] || dom;
    if (t === name || t === dom || t === base || t.includes(dom) || (name.length >= 3 && t.includes(name))) {
      return s;
    }
  }
  return null;
}

export function parseItemSelection(text: string, items: DiscoveryItemChoice[]): DiscoveryItemChoice | null {
  const t = text.toLowerCase().trim();
  const n = extractPickNumber(t);
  if (n && n <= items.length) return items[n - 1];
  const words = t.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2);
  if (!words.length) return null;
  let best: { item: DiscoveryItemChoice; score: number } | null = null;
  for (const item of items) {
    const title = item.title.toLowerCase();
    if (t.length >= 4 && (title === t || title.includes(t) || t.includes(title))) return item;
    const tw = title.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2);
    if (!tw.length) continue;
    const hits = tw.filter((w) => words.includes(w)).length;
    const score = hits / Math.max(tw.length, 1);
    if (score > (best?.score ?? 0)) best = { item, score };
  }
  return best && best.score >= 0.5 ? best.item : null;
}
