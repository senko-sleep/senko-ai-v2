import type { ScrapedImage } from "@/lib/server/images";

export interface ImageSelectionOptions {
  /** Seed for unique varied selection. Omit to keep pure relevance order without shuffling. */
  seed?: number | string;
  limit?: number;
  /** URLs already shown earlier in the conversation (excluded when fresh alternatives exist). */
  excludeUrls?: Iterable<string>;
  /** Maximum results from any single host in the top pass (default 2). */
  maxPerHost?: number;
}

const QUERY_FILLER = new Set([
  "a", "an", "and", "the", "of", "in", "on", "at", "to", "for", "by", "from", "with", "about",
  "image", "images", "pic", "pics", "picture", "pictures", "photo", "photos", "photograph", "photographs",
  "wallpaper", "wallpapers", "gif", "gifs", "animated", "animation", "gallery", "galleries", "collage",
  "show", "send", "find", "get", "give", "me", "some", "more", "best", "good", "cool", "hd", "4k", "high", "quality",
  "r34", "rule34", "nsfw", "hentai", "porn", "porno", "xxx", "lewd", "nude", "nudes", "naked", "explicit",
  "ecchi", "adult", "spicy", "erotic", "18", "r18", "sex",
]);

const ADULT_QUERY_RE =
  /\b(r34|rule\s*34|nsfw|hentai|porn\w*|xxx|lewd|nude|nudes|naked|explicit|ecchi|topless|sexy|lingerie|bikini|erotic\w*|18\+|r-?18)\b/i;

const GIF_QUERY_RE = /\b(gifs?|animated)\b/i;
const GUIDE_QUERY_RE = /\b(guide|tutorial|diagram|infographic|chart|article|news|blog|tips|benefits|how\s+to|meaning|definition)\b/i;

const EDITORIAL_JUNK_HOSTS =
  /(?:\/\/|\.)(?:greatist\.com|healthline\.com|webmd\.com|cosmopolitan\.com|thepinknews\.com|pinknews\.co\.uk|menshealth\.com|womenshealthmag\.com|verywellhealth\.com|verywellmind\.com|wikihow\.com|medicalnewstoday\.com|buzzfeed\.com|shape\.com|self\.com|glamour\.com|allure\.com|elle\.com|gq\.com|esquire\.com|vice\.com|huffpost\.com|forbes\.com|insider\.com|businessinsider\.com|saphette\.com)(?:$|[/?#])/i;

const EDITORIAL_TITLE_NOISE =
  /\b(what it is|what it's not|what you need to know|everything you need to know|benefits|tips for|position guide|beginner'?s? guide|how to|are scissors a wedge|who does it|making it feel|scissor\s+sisters|clipart|vector|sticker|tesoura|craft\s+scissors|hair\s+scissors)\b/i;

const EDITORIAL_URL_NOISE =
  /(?:facebook-\d+x\d+|untitled-design|og[-_]?image|social[-_]?share|clipart|no-background|hd-png|transparent-\d+|\/blogs\/|\/articles\/|\/health\/|\/happiness\/)/i;

const TINY_THUMB_PATH_RE = /(?:\/images\/mini\/|\/thumbs?\/small\/|\/micro\/|[_/-]tiny[_/-])/i;

const ADULT_MEDIA_HOSTS =
  /(?:\/\/|\.)(?:pictoa\.com|sex\.com|sx\.cdn\.live|pimpandhost\.com|filesor\.com|redgifs\.com|imagefap\.com|erome\.com|phncdn\.com|pornhub\.com|xhamster\.|xhcdn\.com|xvideos\.com|xnxx\.com|lezgifs\.com|donmai\.us|rule34\.xxx|gelbooru\.com|e621\.net|luscious\.net|nhentai\.net|hitomi\.la|booru\.org|spankbang\.com|eporner\.com|xfreehd\.com|sexvid\.xxx|pornpics\.com|nudevista\.com|motherless\.com|rule34\.paheal\.net|xbooru\.com)(?:$|[/?#])/i;

const ADULT_CONTEXT_SIGNAL =
  /\b(?:porn\w*|xxx|nsfw|sex\w*|nude\w*|naked|hentai|r34|rule\s*34|ecchi|lewd\w*|erotic\w*|lesbian\w*|pussy|vagina|clit\w*|cock|dick|penis|cum\w*|anal|boobs?|tits?|titties|breasts?|ass|butt|milf|babe|amateur|hardcore|tribbing|trib|fetish|bdsm|bondage|orgasm|masturbat\w*|dildo|vibrator|strip\w*|lingerie|onlyfans|adult|18\+|r-?18|pornhub|xhamster|xvideos|xnxx|pictoa|pimpandhost|redgifs|lezgifs|imagefap|erome|danbooru|gelbooru|e621|sfw\s*no)\b/i;

/** FNV-1a 32-bit hash for string/number seeds. */
export function hashSeed(seed: number | string): number {
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return (Math.floor(seed) >>> 0) || 0x9e3779b9;
  }
  const str = String(seed);
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 0x9e3779b9;
}

/** Deterministic PRNG (Mulberry32) yielding [0, 1). */
export function createSeededRng(seed: number | string): () => number {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Generate a fresh seed for a new request so repeated queries surface unique selections. */
export function createSelectionSeed(): number {
  return ((Date.now() & 0xffffffff) ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
}

function tokenize(text: string): string[] {
  return (
    text
      .toLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** Light English stemming so "scissoring" matches "scissor", "cats" matches "cat", etc. */
function stemToken(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ies") && token.length > 4) return token.slice(0, -3) + "y";
  if (token.endsWith("es") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
  return token;
}

export function extractSubjectTokens(query: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tokenize(query)) {
    if (raw.length < 2 || QUERY_FILLER.has(raw)) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function tokenMatchesHaystack(queryToken: string, haystackTokens: Set<string>, haystackStems: Set<string>): boolean {
  if (haystackTokens.has(queryToken)) return true;
  const stem = stemToken(queryToken);
  if (stem.length >= 3 && (haystackTokens.has(stem) || haystackStems.has(stem))) return true;
  if (stem.length >= 5) {
    for (const h of haystackTokens) {
      if (h.startsWith(stem) || (h.length >= 5 && queryToken.startsWith(h))) return true;
    }
  }
  return false;
}

function urlHost(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

/** True when a URL explicitly requests a tiny thumbnail (< 180px) via query params or mini path. */
export function isTinyThumbnailUrl(raw: string): boolean {
  if (TINY_THUMB_PATH_RE.test(raw)) return true;
  try {
    const u = new URL(raw);
    for (const key of ["w", "width", "h", "height", "resize", "size"]) {
      const val = u.searchParams.get(key);
      if (!val) continue;
      const firstNum = parseInt(val, 10);
      if (Number.isFinite(firstNum) && firstNum > 0 && firstNum < 180) return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** True when a candidate is a blog/editorial banner or tiny thumbnail unsuitable for an image gallery. */
export function isLowQualityImageCandidate(query: string, img: ScrapedImage): boolean {
  if (isTinyThumbnailUrl(img.url)) return true;
  const wantsGuide = GUIDE_QUERY_RE.test(query);
  if (!wantsGuide) {
    if (EDITORIAL_URL_NOISE.test(img.url)) return true;
    const wantsAdult = ADULT_QUERY_RE.test(query);
    if (wantsAdult && (EDITORIAL_JUNK_HOSTS.test(img.url) || EDITORIAL_JUNK_HOSTS.test(img.source || ""))) {
      return true;
    }
    if (wantsAdult && EDITORIAL_TITLE_NOISE.test(img.alt || "")) {
      return true;
    }
  }
  return false;
}

function isGifUrl(url: string): boolean {
  return /\.gif(?:$|[?#])/i.test(url);
}

/**
 * Score how well an image matches the user's query and format intent.
 * Returns <= 0 for irrelevant/off-topic results when subject tokens exist.
 */
/** Engines whose results are already ranked against the query, so a query-filled caption is fair. */
const TRUSTED_RANKING_ENGINES = new Set(["google", "bing", "ddg", "wallhaven", "danbooru", "gelbooru", "safebooru", "rule34", "e621", "booru"]);

/** True when the caption is just the search query (plus maybe a resolution), not a real description. */
export function isSyntheticAlt(query: string, alt: string): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/\b\d{3,5}\s*x\s*\d{3,5}\b/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const a = norm(alt);
  return a.length > 0 && a === norm(query);
}

export function scoreImageRelevance(query: string, img: ScrapedImage): number {
  const subjectTokens = extractSubjectTokens(query);
  const wantsGif = GIF_QUERY_RE.test(query);
  const wantsAdult = ADULT_QUERY_RE.test(query);
  const wantsGuide = GUIDE_QUERY_RE.test(query);

  let decodedPath = "";
  let decodedSource = "";
  try {
    decodedPath = decodeURIComponent(new URL(img.url).pathname);
  } catch {
    decodedPath = img.url;
  }
  try {
    const s = img.source ? new URL(img.source) : null;
    decodedSource = s ? `${s.hostname} ${decodeURIComponent(s.pathname)}` : "";
  } catch {
    decodedSource = img.source || "";
  }

  // Some engines have no caption of their own and fill the alt with the query. That says nothing
  // about the picture, so it only counts for engines whose own ranking already ties it to the query.
  const syntheticAlt = isSyntheticAlt(query, img.alt || "");
  const trustedRanking = TRUSTED_RANKING_ENGINES.has(img.engine);
  const altText = syntheticAlt && !trustedRanking ? "" : img.alt || "";

  const altTokensList = tokenize(altText);
  const pathTokensList = tokenize(decodedPath);
  const sourceTokensList = tokenize(decodedSource);
  const altTokens = new Set(altTokensList);
  const altStems = new Set(altTokensList.map(stemToken));
  const pathTokens = new Set(pathTokensList);
  const pathStems = new Set(pathTokensList.map(stemToken));
  const sourceTokens = new Set(sourceTokensList);
  const sourceStems = new Set(sourceTokensList.map(stemToken));

  let altMatches = 0;
  let urlMatches = 0;
  let anyMatches = 0;
  let strongMatches = 0;
  for (const token of subjectTokens) {
    const inAlt = tokenMatchesHaystack(token, altTokens, altStems);
    const inPath = tokenMatchesHaystack(token, pathTokens, pathStems);
    const inSource = tokenMatchesHaystack(token, sourceTokens, sourceStems);
    if (inAlt) altMatches++;
    if (inPath || inSource) urlMatches++;
    if (inAlt || inPath) strongMatches++;
    if (inAlt || inPath || inSource) anyMatches++;
  }

  // Strict irrelevance gate: if the query has real subject words and ZERO appear
  // in alt, URL path, or source, mark it irrelevant so random unrelated results are filtered out.
  if (subjectTokens.length > 0 && anyMatches === 0) {
    return -10;
  }

  // Only the page it came from mentions the subject (a fan site's banner, an unrelated stock photo,
  // a quote card): nothing about the image itself does. Keep it as a last-resort fallback only.
  if (subjectTokens.length > 0 && strongMatches === 0) {
    return -3;
  }

  const coverage = subjectTokens.length > 0 ? anyMatches / subjectTokens.length : 1;
  // Multi-word subjects should match at least half their terms to be considered relevant.
  if (subjectTokens.length >= 2 && coverage < 0.5) {
    return -5;
  }

  let score = coverage * 6 + (subjectTokens.length > 0 ? (altMatches / subjectTokens.length) * 2.5 + (urlMatches / subjectTokens.length) * 1.5 : 0);

  // Format intent: GIF queries strongly prefer real .gif files over static thumbnails/banners.
  if (wantsGif) {
    if (isGifUrl(img.url)) score += 3.5;
    else if (/\bgif\b/i.test(img.alt || "") || /\bgif/i.test(decodedSource)) score += 0.5;
    else score -= 1.8;
  }

  // Adult intent: require at least one adult host or adult context signal so literal/SFW
  // homonyms (cartoon scissors, "Scissor Sisters", pie, cats, etc.) never pollute explicit queries.
  if (wantsAdult) {
    const hasAdultHost = ADULT_MEDIA_HOSTS.test(img.url) || ADULT_MEDIA_HOSTS.test(img.source || "");
    const hasAdultText =
      ADULT_CONTEXT_SIGNAL.test(img.alt || "") ||
      ADULT_CONTEXT_SIGNAL.test(decodedPath) ||
      ADULT_CONTEXT_SIGNAL.test(decodedSource);
    if (!hasAdultHost && !hasAdultText) {
      return -8;
    }
    if (hasAdultHost) score += 1.5;
    if (!wantsGuide && (EDITORIAL_TITLE_NOISE.test(img.alt || "") || EDITORIAL_JUNK_HOSTS.test(img.url) || EDITORIAL_JUNK_HOSTS.test(img.source || ""))) {
      score -= 6;
    }
  }

  // Penalize tiny thumbnails even if kept as fallback.
  if (isTinyThumbnailUrl(img.url)) score -= 4;

  // Mild penalty for generic/empty alt text and scraped gallery pages (which often include site og:image logos).
  if (!img.alt || img.alt.trim().length < 3) score -= 0.3;
  if (img.engine === "gallery") score -= 1.2;

  return score;
}

function seededShuffle<T>(items: T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Canonical dedup key that collapses CDN/shard mirror subdomains (s2.pictoa.com vs t1.pictoa.com,
 * i.redd.it vs preview.redd.it, static-ca-cdn.eporner.com vs static-eu-cdn.eporner.com) and size variants.
 */
export function canonicalImageKey(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.hostname.toLowerCase().split(".").filter(Boolean);
    const rootHost = parts.length >= 2 ? parts.slice(-2).join(".") : u.hostname.toLowerCase();
    const path = u.pathname
      .toLowerCase()
      .replace(/\/$/, "")
      .replace(/\.(jpe?g|png|webp|gif|avif)$/, "")
      .replace(/\/(thumbnails?|thumbs?|samples?|previews?|mini)\//g, "/");
    return `${rootHost}${path}`;
  } catch {
    return url.toLowerCase();
  }
}

/**
 * Filter out crappy/irrelevant images, group high-relevance matches into quality tiers,
 * and apply deterministic seeded shuffling + host diversity so every request gets a fresh,
 * unique, on-topic set of images with zero repeats.
 */
export function selectUniqueRelevantImages(
  query: string,
  candidates: ScrapedImage[],
  opts: ImageSelectionOptions = {}
): ScrapedImage[] {
  if (!candidates.length) return [];

  const limit = opts.limit ?? candidates.length;
  const maxPerHost = Math.max(1, opts.maxPerHost ?? 2);
  const exclude = new Set<string>();
  if (opts.excludeUrls) {
    for (const u of opts.excludeUrls) {
      if (u) exclude.add(canonicalImageKey(u));
    }
  }

  // 0. Deduplicate cross-CDN mirror URLs up front (e.g. s2.pictoa.com vs t1.pictoa.com).
  const seenKeys = new Set<string>();
  const uniqueCandidates: ScrapedImage[] = [];
  for (const c of candidates) {
    const key = canonicalImageKey(c.url);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueCandidates.push(c);
  }

  // 1. Strictly exclude previously shown URLs whenever ANY fresh image exists.
  const fresh = exclude.size ? uniqueCandidates.filter((c) => !exclude.has(canonicalImageKey(c.url))) : uniqueCandidates;
  const working = fresh.length > 0 ? fresh : uniqueCandidates;

  // 2. Drop low-quality editorial banners / tiny thumbnails when clean images exist.
  const clean = working.filter((c) => !isLowQualityImageCandidate(query, c));
  const qualityPool = clean.length > 0 ? clean : working;

  // 3. Score every candidate for relevance and NEVER dump irrelevant/trash items back in when relevant ones exist.
  const scored = qualityPool.map((img, index) => ({
    img,
    index,
    score: scoreImageRelevance(query, img),
  }));
  const relevant = scored.filter((s) => s.score > 0);
  const active = relevant.length > 0 ? relevant : scored.filter((s) => s.score > -5);
  if (!active.length) return [];

  // Without a seed, preserve pure relevance + original order (deterministic for tests/callers).
  if (opts.seed === undefined) {
    return active
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, limit)
      .map((s) => s.img);
  }

  // 4. Bucket into relevance tiers so seeded shuffling creates real variety
  //    WITHOUT ever letting low-relevance junk beat high-relevance matches.
  const maxScore = Math.max(...active.map((s) => s.score));
  const tier1Cutoff = maxScore - Math.max(1.5, Math.abs(maxScore) * 0.22);
  const tier2Cutoff = maxScore - Math.max(3.5, Math.abs(maxScore) * 0.48);

  const tier1: typeof active = [];
  const tier2: typeof active = [];
  const tier3: typeof active = [];
  for (const item of active) {
    if (item.score >= tier1Cutoff) tier1.push(item);
    else if (item.score >= tier2Cutoff) tier2.push(item);
    else tier3.push(item);
  }

  const rng = createSeededRng(opts.seed);
  const ordered = [
    ...seededShuffle(tier1, rng),
    ...seededShuffle(tier2, rng),
    ...seededShuffle(tier3, rng),
  ];

  // 5. Host diversity pass: cap images per host in the primary pass so one site
  //    doesn't dominate all top slots; overflow fills remaining slots up to `limit`.
  const hostCounts = new Map<string, number>();
  const primary: ScrapedImage[] = [];
  const overflow: ScrapedImage[] = [];
  for (const { img } of ordered) {
    const host = urlHost(img.url) || img.engine || "unknown";
    const count = hostCounts.get(host) ?? 0;
    if (count < maxPerHost) {
      hostCounts.set(host, count + 1);
      primary.push(img);
    } else {
      overflow.push(img);
    }
  }

  return [...primary, ...overflow].slice(0, limit);
}
