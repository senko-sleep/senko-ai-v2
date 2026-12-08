/**
 * Live Grounding Helper for Universal AI-Generated UI
 *
 * Retrieves real-time or verified grounding context for:
 * 1. YouTube queries (distinguishing currently trending, all-time most viewed,
 *    recent popular, most liked, and category-specific queries).
 * 2. Current news / breaking headlines via Google News RSS.
 * 3. Entity / character / person lookups — web-searched snippets so the AI can
 *    produce a rich, accurate profile UI without hallucinating facts.
 *
 * Never fabricates live statistics; if live retrieval is blocked or offline,
 * returns an explicit limitation note so the AI communicates it transparently.
 */

import { searchYouTube, verifyYouTubeVideo } from "./youtube";
import { bingProvider, ddgProvider, googleApiProvider, proxyProvider, searchWeb, type Provider } from "./web-search";
import type { SafeSearch } from "@/lib/content-policy";

export type YouTubeQueryIntent =
  | "trending_now"
  | "all_time_most_viewed"
  | "recent_popular"
  | "most_liked"
  | "category_specific";

export interface GroundedYouTubeVideo {
  videoId: string;
  title: string;
  channel: string;
  views?: string;
  likes?: string;
  publishedAt?: string;
  duration?: string;
  category?: string;
  url: string;
  thumbnailUrl: string;
}

const VERIFIED_ALL_TIME_YOUTUBE: GroundedYouTubeVideo[] = [
  {
    videoId: "XqZsoesa55w",
    title: "Baby Shark Dance",
    channel: "Pinkfong Baby Shark - Kids' Songs & Stories",
    views: "15.4B+",
    likes: "45M+",
    publishedAt: "Jun 17, 2016",
    duration: "2:17",
    category: "Kids & Music",
    url: "https://www.youtube.com/watch?v=XqZsoesa55w",
    thumbnailUrl: "https://i.ytimg.com/vi/XqZsoesa55w/hqdefault.jpg",
  },
  {
    videoId: "kJQP7kiw5Fk",
    title: "Despacito",
    channel: "Luis Fonsi ft. Daddy Yankee",
    views: "8.6B+",
    likes: "54M+",
    publishedAt: "Jan 12, 2017",
    duration: "4:42",
    category: "Music",
    url: "https://www.youtube.com/watch?v=kJQP7kiw5Fk",
    thumbnailUrl: "https://i.ytimg.com/vi/kJQP7kiw5Fk/hqdefault.jpg",
  },
  {
    videoId: "F4tHL8reNCs",
    title: "Johny Johny Yes Papa",
    channel: "LooLoo Kids",
    views: "7.0B+",
    likes: "21M+",
    publishedAt: "Oct 8, 2016",
    duration: "1:40",
    category: "Kids",
    url: "https://www.youtube.com/watch?v=F4tHL8reNCs",
    thumbnailUrl: "https://i.ytimg.com/vi/F4tHL8reNCs/hqdefault.jpg",
  },
  {
    videoId: "WRVsOCh907o",
    title: "Bath Song",
    channel: "Cocomelon - Nursery Rhymes",
    views: "6.9B+",
    likes: "18M+",
    publishedAt: "May 2, 2018",
    duration: "1:52",
    category: "Kids",
    url: "https://www.youtube.com/watch?v=WRVsOCh907o",
    thumbnailUrl: "https://i.ytimg.com/vi/WRVsOCh907o/hqdefault.jpg",
  },
  {
    videoId: "RgKAFK5djSk",
    title: "See You Again",
    channel: "Wiz Khalifa ft. Charlie Puth",
    views: "6.5B+",
    likes: "44M+",
    publishedAt: "Apr 6, 2015",
    duration: "3:58",
    category: "Music",
    url: "https://www.youtube.com/watch?v=RgKAFK5djSk",
    thumbnailUrl: "https://i.ytimg.com/vi/RgKAFK5djSk/hqdefault.jpg",
  },
  {
    videoId: "JGwWNGJdvx8",
    title: "Shape of You",
    channel: "Ed Sheeran",
    views: "6.4B+",
    likes: "34M+",
    publishedAt: "Jan 30, 2017",
    duration: "4:24",
    category: "Music",
    url: "https://www.youtube.com/watch?v=JGwWNGJdvx8",
    thumbnailUrl: "https://i.ytimg.com/vi/JGwWNGJdvx8/hqdefault.jpg",
  },
];

export function classifyYouTubeIntent(userText: string): {
  isYouTubeQuery: boolean;
  intent: YouTubeQueryIntent;
  label: string;
  searchQuery?: string;
} {
  const lower = userText.toLowerCase();
  const explicitYouTube = /\b(youtube|yt\s+video|trending\s+video|most\s+viewed\s+video|popular\s+video)\b/i.test(lower);
  const popularityRequest = /\b(?:number\s*1|#\s*1|top|best|most[- ]liked|most[- ]viewed|popular|million\s+likes|likes?\s+(?:over|above|more\s+than))\b/i.test(lower)
    && /\b(?:videos?|clips?)\b/i.test(lower);
  if (!explicitYouTube && !popularityRequest) {
    return { isYouTubeQuery: false, intent: "trending_now", label: "" };
  }

  if (/\b(all[- ]time|ever|in\s+history|most[- ]viewed\s+of\s+all)\b/i.test(lower)) {
    return {
      isYouTubeQuery: true,
      intent: "all_time_most_viewed",
      label: "Most-Viewed YouTube Videos of All Time",
    };
  }
  if (/\b(most[- ]liked)\b/i.test(lower)) {
    return {
      isYouTubeQuery: true,
      intent: "most_liked",
      label: "Most-Liked YouTube Videos",
    };
  }
  const catMatch = /\b(gaming|music|tech|technology|science|anime|coding|programming|sports|movies|news)\b/i.exec(lower);
  if (catMatch) {
    const cat = catMatch[1];
    return {
      isYouTubeQuery: true,
      intent: "category_specific",
      label: `Popular YouTube Videos — ${cat.charAt(0).toUpperCase() + cat.slice(1)}`,
      searchQuery: `${cat} trending popular videos`,
    };
  }
  // A user can ask for a popular video without naming YouTube or one of the
  // built-in categories (for example, "number 1 mukbang video"). Search the
  // actual topic instead of letting the model invent a specific recommendation.
  if (!explicitYouTube && popularityRequest) {
    const beforeVideo = lower.split(/\b(?:videos?|clips?)\b/i, 1)[0] || "";
    const topic = beforeVideo
      .replace(/\b(?:number\s*\d+|#\s*\d+|top|best|most[- ]liked|most[- ]viewed|popular|the|a|an|find|show|give|me|what|is|on|of|for|about|youtube)\b/gi, " ")
      .replace(/\s+/g, " ").trim()
      || lower.replace(/\b(?:number\s*\d+|#\s*\d+|top|best|most[- ]liked|most[- ]viewed|popular|youtube|videos?|clips?|with\s+over|over|above|more\s+than|at\s+least|\d+(?:\.\d+)?\s*(?:million|m|k)?\s+likes?)\b/gi, " ").replace(/\s+/g, " ").trim();
    const searchQuery = topic || lower.replace(/\b(?:youtube|videos?|clips?)\b/gi, " ").trim();
    const label = `${popularityRequest ? "Popular YouTube Videos" : "YouTube Search"} — ${searchQuery}`;
    return { isYouTubeQuery: true, intent: "category_specific", label, searchQuery };
  }
  if (/\b(this\s+week|this\s+month|this\s+year|recently|recent)\b/i.test(lower)) {
    return {
      isYouTubeQuery: true,
      intent: "recent_popular",
      label: "Most-Viewed Recent YouTube Videos",
      searchQuery: "trending videos this week",
    };
  }
  return {
    isYouTubeQuery: true,
    intent: "trending_now",
    label: "Currently Trending / Popular YouTube Videos",
    searchQuery: "trending videos right now",
  };
}

export interface GroundedNewsItem {
  title: string;
  source: string;
  publishedAt: string;
  url: string;
  category?: string;
}

async function fetchGoogleNewsRss(topicQuery: string, signal?: AbortSignal): Promise<GroundedNewsItem[]> {
  const rssUrl = topicQuery
    ? `https://news.google.com/rss/search?q=${encodeURIComponent(topicQuery)}&hl=en-US&gl=US&ceid=US:en`
    : "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const res = await fetch(rssUrl, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; SenkoBot/1.0)" },
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items: GroundedNewsItem[] = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(xml)) !== null && items.length < 8) {
      const block = m[1];
      const rawTitle = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(block)?.[1]?.trim() || "";
      const link = /<link>([\s\S]*?)<\/link>/i.exec(block)?.[1]?.trim() || "";
      const pubDate = /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1]?.trim() || "";
      const source = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)?.[1]?.trim() || "";
      if (!rawTitle) continue;
      const cleanTitle = rawTitle
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/ - [^-]+$/, "")
        .trim();
      items.push({
        title: cleanTitle || rawTitle,
        source: source || "News Wire",
        publishedAt: pubDate ? pubDate.replace(/\s+\d{2}:\d{2}:\d{2}\s+GMT$/, "") : "Recent",
        url: link,
      });
    }
    return items;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

const PURE_CLOCK_OR_DATE =
  /^\s*(?:hey|hi|yo|senko)?[\s,]*(?:what(?:'s|\s+is)\s+(?:the\s+)?(?:current\s+)?(?:time|date|day(?:\s+of\s+the\s+week)?)|what\s+(?:time|day)\s+is\s+it|what(?:'s|\s+is)\s+today(?:'s)?\s+date)\b[^?]*\??\s*$/i;

const CREATIVE_OR_CODE_LEAD =
  /^\s*(?:write|compose|draft|draw|code|refactor|debug|translate|explain\s+how\s+to\s+code|summarize\s+this)\b/i;

const TIME_SENSITIVE_PATTERNS: RegExp[] = [
  // Upcoming releases, seasons, episodes, chapters, movies, games, renewals, cancellations.
  /\b(?:when\s+(?:is|does|will|did)\s+.{2,90}\b(?:com(?:e|ing)\s+out|releas(?:e|ed|ing)|air(?:s|ed|ing)?|drop(?:s|ped|ping)?|premier(?:e|ed|ing)?|launch(?:es|ed|ing)?|start(?:s|ed|ing)?|return(?:s|ed|ing)?|end(?:s|ed|ing)?|finish(?:es|ed|ing)?)|release\s+date|air\s+date|premiere\s+date|coming\s+out|out\s+yet|released\s+yet|aired\s+yet|dropped\s+yet|renewed\s+for|cancell?ed|next\s+(?:season|episode|chapter|movie|film|game|album|book|volume|update|patch|dlc|arc|cour|release|iphone|galaxy|console|switch)|new\s+(?:season|episode|chapter|movie|film|game|album|update|patch|dlc|release)|season\s+\d+\b)/i,
  // Recency, current state, and updates.
  /\b(?:latest|newest|most\s+recent|up[- ]to[- ]date|right\s+now|as\s+of\s+(?:now|today|\d{4})|currently|this\s+(?:year|month|week)|last\s+(?:week|month|night)|yesterday|today(?:'s)?|tonight|recent(?:ly)?|what\s+happened\s+(?:to|with|in)|any\s+(?:news|updates?)\s+(?:on|about)|status\s+of|still\s+(?:airing|ongoing|running|in\s+production|together|alive|open|making|working|playing))\b/i,
  // Live/changing facts: officeholders, winners, prices, versions, weather.
  /\b(?:who\s+is\s+(?:the\s+)?(?:current\s+)?(?:president|prime\s+minister|ceo|governor|mayor|king|queen|pope|chancellor|coach|manager|champion|winner|leader|host)\b|who\s+won\b|current\s+(?:price|version|champion|standings|score|weather|leader|president|ceo|status|meta|patch)|latest\s+(?:version|patch|release|update|episode|chapter|season|movie|game|news|model)|stock\s+price|price\s+of|weather\s+(?:in|for)|forecast\s+(?:in|for))\b/i,
  // Explicit recent or future years (2024+).
  /\b20(?:2[4-9]|3\d)\b/,
];

/**
 * True when the user is asking a time-sensitive or current-fact question (release dates,
 * upcoming seasons, latest versions, current officeholders, recent events, etc.) that
 * would produce stale training-cutoff answers without live web grounding.
 */
export function needsLiveWebGrounding(userText: string): boolean {
  const trimmed = userText.trim();
  if (trimmed.length < 8) return false;
  if (PURE_CLOCK_OR_DATE.test(trimmed)) return false;
  if (CREATIVE_OR_CODE_LEAD.test(trimmed)) return false;
  return TIME_SENSITIVE_PATTERNS.some((re) => re.test(trimmed));
}

const NEEDS_YEAR_ANCHOR =
  /\b(?:new|hip|trending|popular|best|top|latest|newest|current(?:ly)?|airing|today(?:'s)?|tonight|right\s+now|this\s+(?:year|season|month|week))\b/i;

/** Strips conversational filler so web & news search engines get a focused query. */
export function buildLiveSearchQuery(userText: string, year = new Date().getFullYear()): string {
  const cleaned = userText
    .replace(/^\s*(?:(?:hey|hi|hello|yo|senko)[\s,!?]+)+/i, "")
    .replace(/^\s*(?:please|pls|can you tell me|could you tell me|do you know|tell me|i want to know|i was wondering|wondering)\s+/i, "")
    .replace(/\s+(?:please|pls|thanks|thank you)\s*[?!.]*$/i, "")
    .replace(/[?!.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  let base = (cleaned || userText.trim()).slice(0, 134);
  if (NEEDS_YEAR_ANCHOR.test(base) && !/\b(?:19|20)\d{2}\b/.test(base)) {
    base = `${base} ${year}`;
  }
  return base.slice(0, 140);
}

function buildNewsKeywordQuery(query: string): string {
  const stripped = query
    .replace(/^\s*(?:when|what|who|where|how|is|are|does|did|will|has|have)\s+(?:is|are|does|did|will|the|a|an)?\s*/i, "")
    .replace(/\b(?:coming\s+out|come\s+out|out\s+yet)\b/gi, "release date")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || query;
}

export interface LiveGroundingOptions {
  composedUI?: boolean;
  safe?: SafeSearch;
  providers?: Provider[];
  searchFn?: typeof searchWeb;
  newsFn?: (topicQuery: string, signal?: AbortSignal) => Promise<GroundedNewsItem[]>;
}

export async function gatherLiveGroundingNote(
  userText: string,
  signal?: AbortSignal,
  onStep?: (step: { id: number; label: string; status: "running" | "done" | "error"; detail?: string; url?: string }) => void,
  opts?: LiveGroundingOptions
): Promise<string> {
  if (!userText || process.env.SENKO_DISABLE_WEB_GROUNDING === "1") return "";

  let stepId = 0;
  const step = (label: string, status: "running" | "done" | "error", detail?: string, url?: string) => {
    onStep?.({ id: stepId++, label, status, detail, url });
  };

  // 1. Check YouTube intent
  const yt = classifyYouTubeIntent(userText);
  if (yt.isYouTubeQuery) {
    if (yt.intent === "all_time_most_viewed" || yt.intent === "most_liked") {
      step("Loading verified all-time YouTube records", "done");
      return (
        `\n\n[GROUNDED YOUTUBE DATA — ${yt.label}]\n` +
        `Interpretation detected: "${yt.label}". Use \`video_grid\` with \`dataStatus: "historical"\` and \`interpretation: "${yt.label}"\`.\n` +
        `Verified all-time records (DO NOT invent fake live view counts):\n` +
        JSON.stringify(VERIFIED_ALL_TIME_YOUTUBE, null, 2)
      );
    }

    // Use searchYouTube() — results verified via oEmbed before presenting.
    step(`Searching YouTube for "${yt.searchQuery ?? "trending videos"}"`, "running");
    const outcome = await searchYouTube(
      {
        query: yt.searchQuery ?? "trending videos right now",
        sort: yt.intent === "category_specific" ? "views" : "relevance",
        limit: 8,
      },
      { signal, verify: verifyYouTubeVideo }
    ).catch(() => null);

    if (outcome?.ok && outcome.results.length >= 3) {
      step(`Found ${outcome.results.length} verified videos`, "done", outcome.source);
      return (
        `\n\n[LIVE YOUTUBE DATA RETRIEVED — ${yt.label}]\n` +
        `Interpretation detected: "${yt.label}". Source: ${outcome.source}. Render a \`video_grid\` component with \`dataStatus: "live"\` and \`interpretation: "${yt.label}"\` using these real retrieved videos (preserve their exact videoId, title, channel, and url; never invent statistics). Search results do not provide reliable like counts, so do not claim a video meets a requested like threshold or call one the definitive #1; say briefly that likes could not be verified. Keep prose focused on the user's topic and these results; don't add unsupported creator anecdotes, video details, or superlatives.\n` +
        JSON.stringify(outcome.results, null, 2)
      );
    }

    return (
      `\n\n[YOUTUBE DATA LIMITATION NOTICE — ${yt.label}]\n` +
      `Live YouTube trending telemetry could not be retrieved in this environment. ` +
      `CRITICAL RULE: NEVER invent live view counts, current #1 trending rankings, or fake popularity statistics. ` +
      `Instead, render a \`video_grid\` with \`dataStatus: "historical"\`, \`interpretation: "${yt.label} (Verified All-Time Reference — Live Feed Unavailable)"\`, and \`statusNote: "Live YouTube trending feed could not be reached right now; showing verified all-time most-viewed YouTube videos for reference."\` using these real verified videos:\n` +
      JSON.stringify(VERIFIED_ALL_TIME_YOUTUBE, null, 2)
    );
  }

  // 2. Check News / Current Events intent
  const isNewsQuery = /\b(latest\s+.*news|news\s+today|breaking\s+news|current\s+events|what\s+happened\s+in\s+the\s+news|headlines\s+today|tech(?:nology)?\s+news|science\s+news|world\s+news)\b/i.test(
    userText
  );
  const runNews = opts?.newsFn ?? fetchGoogleNewsRss;
  if (isNewsQuery) {
    const topicMatch = /\b(technology|tech|science|ai|business|gaming|world|sports|entertainment|space)\b/i.exec(userText);
    const topic = topicMatch ? `${topicMatch[1]} news` : "";
    const articles = await runNews(topic, signal);
    if (articles.length >= 2) {
      return (
        `\n\n[LIVE NEWS HEADLINES RETRIEVED]\n` +
        `Use a \`news_feed\` component with \`dataStatus: "live"\` and populate it ONLY with these real retrieved headlines, sources, timestamps, and URLs (never fabricate headlines or URLs):\n` +
        JSON.stringify(articles, null, 2)
      );
    }
    return (
      `\n\n[LIVE NEWS LIMITATION NOTICE]\n` +
      `Live news RSS feed could not be reached right now. CRITICAL RULE: Do NOT fabricate breaking headlines, timestamps, or fake news URLs. Clearly state that live news retrieval is currently unavailable and offer to discuss major recent themes or analyze a specific article/link provided by the user.`
    );
  }

  // 3. Time-sensitive / current-fact queries (release dates, upcoming seasons, latest versions, etc.)
  if (needsLiveWebGrounding(userText)) {
    const query = buildLiveSearchQuery(userText);
    const newsQuery = buildNewsKeywordQuery(query);
    const today = new Date().toISOString().slice(0, 10);
    const searchStepId = stepId++;
    onStep?.({ id: searchStepId, label: `Searching the web for "${query}"`, status: "running" });

    const deadline = AbortSignal.timeout(6_000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const httpProviders: Provider[] = opts?.providers ?? [
      ...(process.env.SEARCH_API_URL ? [proxyProvider] : []),
      googleApiProvider,
      bingProvider,
      ddgProvider,
    ];
    const runSearch = opts?.searchFn ?? searchWeb;

    const [webRun, newsItems] = await Promise.all([
      runSearch(query, {
        safe: opts?.safe ?? "moderate",
        count: 6,
        signal: combined,
        providers: httpProviders,
        checkLinks: false,
      }).catch(() => null),
      runNews(newsQuery, combined).catch(() => [] as GroundedNewsItem[]),
    ]);

    const webResults = webRun?.results.slice(0, 6) ?? [];
    const recentNews = newsItems.slice(0, 5);
    const total = webResults.length + recentNews.length;

    if (total > 0) {
      onStep?.({
        id: searchStepId,
        label: `Found ${total} live source${total === 1 ? "" : "s"} for "${query}"`,
        status: "done",
        url: webResults[0]?.url || recentNews[0]?.url,
      });
      const sections: string[] = [];
      if (webResults.length) {
        sections.push(
          "Web search results:\n" +
            webResults
              .map((r, i) => `${i + 1}. [${r.title}](${r.url})${r.snippet ? `\n   ${r.snippet}` : ""}`)
              .join("\n")
        );
      }
      if (recentNews.length) {
        sections.push(
          "Recent news headlines (with publication dates):\n" +
            recentNews
              .map((n, i) => `${i + 1}. ${n.title} (${n.source}, ${n.publishedAt})\n   ${n.url}`)
              .join("\n")
        );
      }
      return (
        `\n\n[LIVE WEB GROUNDING — "${query}" — Today is ${today}]\n` +
        `CRITICAL ACCURACY RULE: Base your answer on these live web results and today's date (${today}). ` +
        `Do NOT rely on outdated training-data dates or present past years/seasons as still upcoming, and ignore stale evergreen lists from earlier years that describe old shows/releases as "airing now" or "today". ` +
        `If a season, release, or event already happened before ${today}, state that clearly and report the latest status for what comes next (or say it hasn't been announced yet if the sources confirm that). ` +
        `Prefer the most recently dated sources when sources disagree, and link to 1-2 helpful sources.\n\n` +
        sections.join("\n\n")
      );
    }

    onStep?.({
      id: searchStepId,
      label: `Web search unavailable for "${query}"`,
      status: "error",
    });
    return (
      `\n\n[LIVE WEB GROUNDING UNAVAILABLE — "${query}" — Today is ${today}]\n` +
      `Live web search could not retrieve current results right now. ` +
      `CRITICAL RULE: Do NOT present outdated release dates or pre-${today.slice(0, 4)} announcements from your training data as current or upcoming. ` +
      `Be upfront that you couldn't reach live search to verify the latest status as of ${today}, and avoid guessing release dates.`
    );
  }

  return "";
}

// ─── Entity / character / person web-search grounding ────────────────────────

export interface WebSnippet {
  title: string;
  url: string;
  snippet: string;
}

/**
 * Extracts the entity/character name the user wants to look up from a combined
 * "who is X ... and make the ui" message.  Returns null when no recognisable
 * entity lookup pattern is found.
 */
export function extractEntityQuery(userText: string): string | null {
  const lower = userText.toLowerCase();

  // Everyday questions ("what time is it", "weather today") are not a subject to research.
  if (/\b(?:what\s+time|time\s+is\s+it|what\s+day|what(?:'s|\s+is)\s+(?:the\s+)?date|today|tonight|tomorrow|right\s+now|weather|forecast|temperature)\b/i.test(userText)) return null;
  // Reject common non-entity "what is X" queries early
  if (/\bwhat\s+is\s+(?:the\s+)?(?:weather|time|date|temperature|capital|currency|population|distance|difference|definition|meaning|synonym)\b/i.test(userText)) return null;
  if (/\bwrite\s+(?:me\s+)?(?:a|an)\s+\w+\b/i.test(userText)) return null;

  // "who is X", "what is X" (entity-specific, not generic facts)
  const whoIs = /\b(?:who|what)\s+is\s+([A-Za-z0-9 '\-]{2,60}?)(?:\s*[,?.!]|\s+and\b|\s+look|\s+make|\s+show|\s+create|\s+build|\s+generate|\s+(?:us|use|using|with|in|as|via)?\s*(?:an?\s+|the\s+)?(?:ui|interface)\b|\s*$)/i.exec(userText);
  if (whoIs) {
    const candidate = whoIs[1].trim();
    // Reject generic/common noun phrases (single common words, weather, etc.)
    if (/^(?:the|a|an|this|that|it|he|she|they|we|you|i|me)\b/i.test(candidate)) return null;
    if (candidate.split(" ").length === 1 && /^(?:weather|time|date|love|life|death|war|peace|art|music|math|science|history|politics|religion|philosophy)\b/i.test(candidate)) return null;
    return candidate;
  }

  const lookUp = /\b(?:look\s+(?:it\s+)?up|search(?:\s+for)?|find|tell\s+me\s+about|info(?:rmation)?\s+(?:on|about))\s+([A-Za-z0-9 '\-]{2,60}?)(?:\s*[,?.!]|\s+and\b|\s+look|\s+make|\s+show|\s+create|\s+build|\s+generate|\s*$)/i.exec(userText);
  if (lookUp) return lookUp[1].trim();

  // "X profile", "X wiki", "X character" — often the subject comes before the UI ask
  if (/\b(profile|wiki|character|info|card|page)\b/i.test(lower)) {
    const beforeUI = userText.replace(/\b(create|make|show|generate|build|design|render)\s+(the\s+)?(ui|interface|card|profile|page)\b.*/i, "").trim();
    if (beforeUI && beforeUI.length < 80 && beforeUI !== userText) return beforeUI.trim();
  }

  // "make a ui for X", "build a ui showing goku", "X ui please": remove the request words and keep the subject.
  if (/\b(?:ui|interface|infographic|profile|infobox)\b/i.test(userText)) {
    const subject = userText
      .replace(/\b(?:please|pls|can you|could you|i want|i need|give me|for me|now|thanks?)\b/gi, " ")
      .replace(/\b(?:create|make|build|generate|design|render|show(?:ing)?|do|draw|code)\b/gi, " ")
      .replace(/\b(?:me|an?|the|some|nice|cool|beautiful|clean|good|rich|interactive|themed|custom|full|detailed|dynamic)\b/gi, " ")
      .replace(/\b(?:ui|interface|infographic|profile|infobox|page|card|wiki|layout|design)\b/gi, " ")
      .replace(/\b(?:for|of|about|on|with|that shows|showing)\b/gi, " ")
      .replace(/[^\p{L}\p{N}'\- ]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    const words = subject.split(" ").filter(Boolean);
    // A real subject is a short name-like phrase, not leftover sentence.
    // A leftover question ("what time is it in") is not a name either.
    if (/^(?:what|how|when|where|why|which|is|are|can|could|do|does|will|should)\b/i.test(subject)) return null;
    if (words.length >= 1 && words.length <= 5 && subject.length >= 3 && !/^(?:it|this|that|something|anything|everything|data|stats|dashboard|app|website|game|pokedex|encyclopedia|wiki|tracker|calculator|quiz|timer|todo|calendar|weather)$/i.test(subject)) return subject;
  }

  return null;
}

/**
 * Fetches real web-search snippets for an entity name from the configured
 * search proxy or by directly hitting DuckDuckGo / Bing HTML.
 * Returns up to `limit` snippets or an empty array on failure.
 */
export async function fetchEntityWebSnippets(
  entityQuery: string,
  signal?: AbortSignal,
  limit = 6
): Promise<WebSnippet[]> {
  const searchApiUrl = process.env.SEARCH_API_URL;
  const deadline = AbortSignal.timeout(10_000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;

  // Try the app's own search proxy first (Render/Railway sidecar avoids scraping blocks)
  if (searchApiUrl) {
    try {
      const res = await fetch(
        `${searchApiUrl}/search?q=${encodeURIComponent(entityQuery + " wiki")}&safe=off`,
        { signal: combined }
      );
      if (res.ok) {
        const data = (await res.json()) as { results?: WebSnippet[] };
        if (Array.isArray(data.results) && data.results.length > 0) {
          return data.results.slice(0, limit);
        }
      }
    } catch { /* fall through */ }
  }

  // Direct DuckDuckGo HTML scraping (works from Node, often blocked on serverless)
  for (const url of [
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(entityQuery + " wiki character")}&kp=-2`,
    `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(entityQuery + " wiki character")}&kp=-2`,
  ]) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; SenkoBot/1.0)", Accept: "text/html" },
        signal: combined,
      });
      if (!res.ok) continue;
      const html = await res.text();
      const snippets = parseDDGSnippets(html, limit);
      if (snippets.length > 0) return snippets;
    } catch { /* next engine */ }
  }

  // Direct Bing HTML scraping fallback
  try {
    const res = await fetch(
      `https://www.bing.com/search?q=${encodeURIComponent(entityQuery + " wiki character")}&safeSearch=Off`,
      { headers: { "User-Agent": "Mozilla/5.0 (compatible; SenkoBot/1.0)", Accept: "text/html", Referer: "https://www.bing.com/" }, signal: combined }
    );
    if (res.ok) {
      const html = await res.text();
      const snippets = parseBingSnippets(html, limit);
      if (snippets.length > 0) return snippets;
    }
  } catch { /* give up */ }

  return [];
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ").trim();
}

function decodeDDGUrl(raw: string): string {
  try {
    const clean = raw.replace(/&amp;/g, "&");
    const decoded = decodeURIComponent(clean);
    if (decoded.startsWith("/") || decoded.startsWith("//")) {
      const uddg = new URL(`https://duckduckgo.com${decoded}`);
      return uddg.searchParams.get("uddg") || raw;
    }
    if (decoded.startsWith("http")) return decoded;
  } catch { /* ignore */ }
  return raw;
}

function parseDDGSnippets(html: string, limit: number): WebSnippet[] {
  const results: WebSnippet[] = [];
  const combined = /<a[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>(.*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = combined.exec(html)) !== null && results.length < limit) {
    const url = decodeDDGUrl(m[1]);
    const title = stripHtml(m[2]);
    const snippet = stripHtml(m[3]);
    if (title && url.startsWith("http")) results.push({ title, url, snippet });
  }
  return results;
}

function parseBingSnippets(html: string, limit: number): WebSnippet[] {
  const results: WebSnippet[] = [];
  const algo = /<li class="b_algo"[^>]*>[\s\S]*?<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>(.*?)<\/a>[\s\S]*?<p[^>]*>(.*?)<\/p>/gi;
  let m: RegExpExecArray | null;
  while ((m = algo.exec(html)) !== null && results.length < limit) {
    const url = m[1];
    const title = stripHtml(m[2]);
    const snippet = stripHtml(m[3]);
    if (title && url) results.push({ title, url, snippet });
  }
  return results;
}

/**
 * Returns a grounding note for entity/character/person UI requests.
 * Searches the web for real facts and injects them so the LLM can generate
 * a fully populated profile/UI without inventing data.
 */
export async function gatherEntityGroundingNote(
  entityQuery: string,
  signal?: AbortSignal,
  onStep?: (step: { id: number; label: string; status: "running" | "done" | "error"; detail?: string }) => void
): Promise<string> {
  if (!entityQuery) return "";
  onStep?.({ id: 0, label: `Looking up "${entityQuery}"`, status: "running" });
  const snippets = await fetchEntityWebSnippets(entityQuery, signal);
  if (snippets.length === 0) {
    onStep?.({ id: 0, label: `Looking up "${entityQuery}"`, status: "error", detail: "No search results" });
    return (
      `\n\n[ENTITY LOOKUP — "${entityQuery}" — SEARCH UNAVAILABLE]\n` +
      `Web search could not be reached. Use your parametric knowledge about "${entityQuery}" to generate the richest possible UI. ` +
      `Fill the profile with real attributes, bio, traits, abilities, relationships, and appearances from your training data. ` +
      `Use imageQuery with the character name + series/context (e.g. "${entityQuery} official artwork") to fetch real images. ` +
      `Never invent URLs, statistics, or facts you are not confident about.`
    );
  }
  onStep?.({ id: 0, label: `Found ${snippets.length} results for "${entityQuery}"`, status: "done" });
  return (
    `\n\n[WEB SEARCH RESULTS — "${entityQuery}"]\n` +
    `Use these real web snippets as your factual source. Extract all available information (description, role, attributes, relationships, ` +
    `media appearances, trivia) from them and populate a rich, comprehensive UI node (use "profile" for characters/people, plus supporting ` +
    `sections like "timeline", "key_value", "stat_grid", "gallery" etc. inside a "stack"). ` +
    `Use imageQuery with specific keywords (e.g. "${entityQuery} official artwork") — NEVER invent imageUrl values.\n` +
    `Web results:\n` +
    snippets.map((s, i) => `${i + 1}. [${s.title}](${s.url})\n   ${s.snippet}`).join("\n\n")
  );
}
