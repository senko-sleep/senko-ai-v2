// Universal, context-aware in-chat Discovery Agent.
// Handles structured UI actions (DiscoveryAction), natural-language follow-ups ("on here",
// "the second one", "pick one for me", "something shorter"), autonomous query/source recovery,
// and persistent task state across turns — with zero category-specific hardcoding.
import type { MessageMeta, StoredMessage } from "./chats";
import type { SafeSearch } from "@/lib/content-policy";
import { complete } from "@/lib/llm";
import { newId } from "./db";
import type {
  DiscoveryAction,
  DiscoveryCard,
  DiscoveryItemChoice,
  DiscoverySiteChoice,
  DiscoveryStep,
  DiscoveryTaskState,
} from "@/lib/discovery/types";
import {
  DISCOVERY_CLASSIFIER_PROMPT,
  DISCOVERY_CURATE_SITES_PROMPT,
  DISCOVERY_REFORMULATE_QUERY_PROMPT,
  fallbackDiscoveryTask,
  isAutoPickRequest,
  isInAppPreference,
  isPickAnotherRequest,
  isSwitchSiteRequest,
  looksLikeDiscoveryIntent,
  parseClassifiedIntent,
  parseItemSelection,
  parseSiteSelection,
} from "@/lib/discovery/intent";
import { checkAdultImageRequest } from "./adult-guard";
import { buildEntityDossier } from "./entity-dossier";
import { searchWeb } from "./web-search";
import type { WebResult } from "@/lib/search/types";

type StepCallback = (s: {
  id: number;
  label: string;
  status: "running" | "done" | "error";
  detail?: string;
  url?: string;
}) => void;

export interface DiscoveryTurn {
  content: string;
  meta: Pick<MessageMeta, "discovery">;
}

export interface DiscoveryTurnOptions {
  chatId?: string;
  provider?: string;
  signal?: AbortSignal;
  agentAction?: DiscoveryAction;
  /** Optional injection point for tests. */
  searchFn?: typeof searchWeb;
  /** Optional injection point for tests. */
  completeFn?: typeof complete;
}

const AGGREGATOR_DOMAINS = new Set([
  "reddit.com", "quora.com", "wikipedia.org", "en.wikipedia.org", "fandom.com",
  "pinterest.com", "facebook.com", "twitter.com", "x.com", "instagram.com",
  "tiktok.com", "linkedin.com", "medium.com", "forbes.com", "techradar.com",
  "pcmag.com", "screenrant.com", "cbr.com", "ign.com", "wikihow.com",
]);

function lastDiscoveryCard(history: StoredMessage[], taskId?: string): DiscoveryCard | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant") continue;
    const d = m.meta?.discovery;
    if (!d) continue;
    if (!taskId || d.task.taskId === taskId) return d;
  }
  return undefined;
}

function cleanDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

function rootOrigin(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.hostname}`;
  } catch {
    return rawUrl;
  }
}

function siteNameFromDomain(domain: string): string {
  const base = domain.split(".")[0] || domain;
  return base.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function toSiteCandidates(results: WebResult[], task: DiscoveryTaskState): DiscoverySiteChoice[] {
  const failed = new Set(task.failedDomains.map((d) => d.toLowerCase()));
  const byDomain = new Map<string, DiscoverySiteChoice>();
  for (const r of results) {
    const domain = cleanDomain(r.url);
    if (!domain || byDomain.has(domain) || failed.has(domain)) continue;
    byDomain.set(domain, {
      id: `site-${byDomain.size + 1}`,
      name: siteNameFromDomain(domain),
      domain,
      url: rootOrigin(r.url),
      blurb: (r.snippet || r.title || `Explore ${domain}`).slice(0, 120),
      adult: task.adult || r.category === "adult" || undefined,
    });
  }
  const all = [...byDomain.values()];
  const direct = all.filter((s) => !AGGREGATOR_DOMAINS.has(s.domain));
  return (direct.length >= 2 ? direct : all).slice(0, 8);
}

async function curateSites(
  task: DiscoveryTaskState,
  candidates: DiscoverySiteChoice[],
  opts: DiscoveryTurnOptions
): Promise<DiscoverySiteChoice[]> {
  if (candidates.length <= 1) return candidates;
  const runComplete = opts.completeFn ?? complete;
  try {
    const sig = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000);
    const payload = candidates.map((c) => ({ id: c.id, domain: c.domain, name: c.name, snippet: c.blurb }));
    const res = await runComplete(
      [
        { role: "system", content: DISCOVERY_CURATE_SITES_PROMPT },
        { role: "user", content: `Goal: ${task.action} ${task.subject}\nCandidates:\n${JSON.stringify(payload)}` },
      ],
      { provider: opts.provider, signal: sig, json: true, fast: true, maxTokens: 450, thinking: "off" }
    );
    const raw = res.text.trim();
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s === -1 || e <= s) return candidates.slice(0, 6);
    const parsed = JSON.parse(raw.slice(s, e + 1)) as {
      picks?: { id?: string; name?: string; blurb?: string; category?: string }[];
    };
    if (!Array.isArray(parsed.picks) || !parsed.picks.length) return candidates.slice(0, 6);
    const byId = new Map(candidates.map((c) => [c.id, c]));
    const curated: DiscoverySiteChoice[] = [];
    const seen = new Set<string>();
    for (const pick of parsed.picks) {
      if (!pick?.id || seen.has(pick.id)) continue;
      const base = byId.get(pick.id);
      if (!base) continue;
      seen.add(pick.id);
      curated.push({
        ...base,
        name: typeof pick.name === "string" && pick.name.trim() ? pick.name.trim().slice(0, 48) : base.name,
        blurb: typeof pick.blurb === "string" && pick.blurb.trim() ? pick.blurb.trim().slice(0, 120) : base.blurb,
        category: typeof pick.category === "string" && pick.category.trim() ? pick.category.trim().slice(0, 24) : base.category,
      });
      if (curated.length >= 6) break;
    }
    return curated.length ? curated : candidates.slice(0, 6);
  } catch {
    return candidates.slice(0, 6);
  }
}

async function reformulateQueries(
  task: DiscoveryTaskState,
  opts: DiscoveryTurnOptions
): Promise<string[]> {
  const runComplete = opts.completeFn ?? complete;
  const fallbacks = [
    `${task.subject} ${task.action} online`,
    `${task.subject} websites`,
    task.subject,
  ].filter((q) => !task.failedQueries.includes(q.toLowerCase()));
  try {
    const sig = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(4_000)]) : AbortSignal.timeout(4_000);
    const res = await runComplete(
      [
        { role: "system", content: DISCOVERY_REFORMULATE_QUERY_PROMPT },
        {
          role: "user",
          content: JSON.stringify({
            goal: task.originalGoal,
            action: task.action,
            subject: task.subject,
            failedQueries: task.failedQueries,
          }),
        },
      ],
      { provider: opts.provider, signal: sig, json: true, fast: true, maxTokens: 160, thinking: "off" }
    );
    const raw = res.text.trim();
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s !== -1 && e > s) {
      const parsed = JSON.parse(raw.slice(s, e + 1)) as { queries?: unknown };
      if (Array.isArray(parsed.queries)) {
        const cleaned = parsed.queries
          .filter((q): q is string => typeof q === "string" && q.trim().length >= 2)
          .map((q) => q.trim().slice(0, 120))
          .filter((q) => !task.failedQueries.includes(q.toLowerCase()));
        if (cleaned.length) return [...cleaned, ...fallbacks].slice(0, 3);
      }
    }
  } catch {
    // Use deterministic fallbacks.
  }
  return fallbacks.slice(0, 3);
}

function toItemChoices(results: WebResult[], site: DiscoverySiteChoice): DiscoveryItemChoice[] {
  const seen = new Set<string>();
  const items: DiscoveryItemChoice[] = [];
  for (const r of results) {
    const url = r.url.trim();
    if (!url || seen.has(url)) continue;
    const domain = cleanDomain(url);
    let path = "/";
    try { path = new URL(url).pathname; } catch { /* ignore */ }
    if (/^\/(?:login|signin|register|signup|terms|privacy|dmca|contact|about)\b/i.test(path)) continue;
    seen.add(url);
    const cleanTitle = (r.title || site.name)
      .replace(/\s*[-|–—]\s*[^-|–—]{2,40}$/, "")
      .trim()
      .slice(0, 110);
    items.push({
      id: `item-${items.length + 1}`,
      title: cleanTitle || r.title.slice(0, 110),
      url,
      domain: domain || site.domain,
      description: r.snippet ? r.snippet.slice(0, 150) : undefined,
      meta: domain && domain !== site.domain ? domain : site.name,
    });
    if (items.length >= 8) break;
  }
  const deep = items.filter((item) => {
    try { return new URL(item.url).pathname.replace(/\/+$/, "").length > 1; } catch { return false; }
  });
  return deep.length >= 2 ? deep : items;
}

function recordFailedQuery(task: DiscoveryTaskState, query: string): DiscoveryTaskState {
  const q = query.trim().toLowerCase();
  if (!q || task.failedQueries.includes(q)) return task;
  return { ...task, failedQueries: [...task.failedQueries.slice(-8), q] };
}

function recordFailedDomain(task: DiscoveryTaskState, domain: string): DiscoveryTaskState {
  const d = domain.trim().toLowerCase();
  if (!d || task.failedDomains.includes(d)) return task;
  return { ...task, failedDomains: [...task.failedDomains.slice(-8), d] };
}

async function searchSiteForItems(
  task: DiscoveryTaskState,
  site: DiscoverySiteChoice,
  safe: SafeSearch,
  opts: DiscoveryTurnOptions
): Promise<{ items: DiscoveryItemChoice[]; engines: string[]; task: DiscoveryTaskState }> {
  const runSearch = opts.searchFn ?? searchWeb;
  let nextTask = task;
  const queries = [
    `site:${site.domain} ${task.itemSearchHint}`,
    `site:${site.domain} ${task.subject}`,
    `${site.name} ${task.subject}`,
  ].filter((q) => !nextTask.failedQueries.includes(q.toLowerCase()));

  let bestResults: WebResult[] = [];
  let engines: string[] = [];

  for (const query of queries) {
    if (opts.signal?.aborted) break;
    const run = await runSearch(query, {
      safe,
      count: 12,
      chatId: opts.chatId,
      signal: opts.signal,
      checkLinks: false,
    });
    if (run.results.length > bestResults.length) {
      bestResults = run.results;
      engines = run.engines;
    }
    if (toItemChoices(bestResults, site).length >= 3) break;
    if (!run.results.length) nextTask = recordFailedQuery(nextTask, query);
  }

  return { items: toItemChoices(bestResults, site), engines, task: nextTask };
}

async function exploreSiteWithRecovery(
  task: DiscoveryTaskState,
  preferredSite: DiscoverySiteChoice,
  allSites: DiscoverySiteChoice[],
  priorSteps: DiscoveryStep[],
  safe: SafeSearch,
  step: StepCallback,
  opts: DiscoveryTurnOptions & { autoPick?: boolean; startedAt: number }
): Promise<DiscoveryTurn> {
  const baseSteps = priorSteps.filter((s) => s.id === "plan" || s.id === "search-sites");
  const triedSites: DiscoverySiteChoice[] = [
    preferredSite,
    ...allSites.filter(
      (s) => s.id !== preferredSite.id && !task.failedDomains.includes(s.domain.toLowerCase())
    ),
  ];

  let nextTask = task;
  let activeSite = preferredSite;
  let foundItems: DiscoveryItemChoice[] = [];
  let engines: string[] = [];
  const explorationSteps: DiscoveryStep[] = [];

  // Try the chosen site first; if it yields nothing, autonomously try up to 2 untried alternatives.
  for (let attempt = 0; attempt < Math.min(triedSites.length, 3); attempt++) {
    const candidate = triedSites[attempt];
    const t0 = Date.now();
    const label = attempt === 0
      ? `Searching ${candidate.name} for ${nextTask.subject}`
      : `Trying ${candidate.name} instead`;
    step({ id: 2 + attempt, label, status: "running", url: candidate.url });

    const res = await searchSiteForItems(nextTask, candidate, safe, opts);
    nextTask = res.task;
    const durationMs = Date.now() - t0;

    if (res.items.length > 0) {
      activeSite = candidate;
      foundItems = res.items;
      engines = res.engines;
      const doneLabel = `Found ${foundItems.length} result${foundItems.length === 1 ? "" : "s"} on ${candidate.name}`;
      step({ id: 2 + attempt, label: doneLabel, status: "done", detail: engines.join(", ") || candidate.domain, url: candidate.url });
      explorationSteps.push({
        id: `search-site-${attempt}`,
        label: doneLabel,
        status: "done",
        detail: engines.join(", ") || candidate.domain,
        url: candidate.url,
        durationMs,
      });
      break;
    }

    nextTask = recordFailedDomain(nextTask, candidate.domain);
    const missLabel = `No direct titles returned from ${candidate.name}`;
    step({ id: 2 + attempt, label: missLabel, status: "error", url: candidate.url });
    explorationSteps.push({
      id: `search-site-${attempt}`,
      label: missLabel,
      status: "error",
      detail: attempt + 1 < Math.min(triedSites.length, 3) ? "Trying next source automatically" : undefined,
      url: candidate.url,
      durationMs,
    });
  }

  // Fallback to opening the chosen site directly if all deep searches came up empty.
  if (!foundItems.length) {
    foundItems = [
      {
        id: "item-1",
        title: `Explore ${nextTask.subject} on ${preferredSite.name}`,
        url: preferredSite.url,
        domain: preferredSite.domain,
        description: preferredSite.blurb,
        meta: preferredSite.domain,
      },
    ];
    activeSite = preferredSite;
  }

  const chooseStep: DiscoveryStep = {
    id: "choose-site",
    label: `Selected ${activeSite.name}`,
    status: "done",
    detail: activeSite.domain,
    url: activeSite.url,
  };

  const shouldAutoPick = Boolean(opts.autoPick || nextTask.preferInApp);
  if (shouldAutoPick) {
    const picked = foundItems[0];
    const finalSteps: DiscoveryStep[] = [
      ...baseSteps,
      chooseStep,
      ...explorationSteps,
      {
        id: "pick-item",
        label: `Prepared "${picked.title}"`,
        status: "done",
        detail: nextTask.preferInApp ? "Ready to open inside the app" : picked.domain,
        url: picked.url,
      },
    ];
    step({ id: 6, label: `Prepared "${picked.title}"`, status: "done", url: picked.url });
    return {
      content: nextTask.preferInApp
        ? `Ready to ${nextTask.action} **${picked.title}** from **${activeSite.name}** right here in the app.`
        : `I picked **${picked.title}** on **${activeSite.name}** for you. Open it in the app or a new tab, or switch to another option below.`,
      meta: {
        discovery: {
          stage: "picked",
          task: nextTask,
          steps: finalSteps,
          site: activeSite,
          item: picked,
          alternatives: foundItems.filter((i) => i.id !== picked.id),
          otherSites: allSites,
          inAppMode: nextTask.preferInApp ? "live" : undefined,
          elapsedMs: Date.now() - opts.startedAt,
        },
      },
    };
  }

  const steps: DiscoveryStep[] = [
    ...baseSteps,
    chooseStep,
    ...explorationSteps,
    {
      id: "pick-item",
      label: "Preparing interactive choices",
      status: "done",
      detail: `${foundItems.length} option${foundItems.length === 1 ? "" : "s"} ready`,
    },
  ];
  return {
    content: `Here's what I found on **${activeSite.name}** for **${nextTask.subject}**. Pick one to open, or let me choose for you.`,
    meta: {
      discovery: {
        stage: "items",
        task: nextTask,
        steps,
        site: activeSite,
        items: foundItems,
        otherSites: allSites,
        elapsedMs: Date.now() - opts.startedAt,
      },
    },
  };
}

function buildPickedTurn(
  task: DiscoveryTaskState,
  site: DiscoverySiteChoice,
  item: DiscoveryItemChoice,
  allItems: DiscoveryItemChoice[],
  otherSites: DiscoverySiteChoice[],
  priorSteps: DiscoveryStep[],
  startedAt: number
): DiscoveryTurn {
  const baseSteps = priorSteps.filter((s) => s.id !== "pick-item");
  const steps: DiscoveryStep[] = [
    ...baseSteps,
    {
      id: "pick-item",
      label: `Selected "${item.title}"`,
      status: "done",
      detail: task.preferInApp ? "Ready in app" : item.domain,
      url: item.url,
    },
  ];
  return {
    content: task.preferInApp
      ? `Ready to ${task.action} **${item.title}** from **${site.name}** right here in the app.`
      : `Ready to ${task.action} **${item.title}** on **${site.name}**.`,
    meta: {
      discovery: {
        stage: "picked",
        task,
        steps,
        site,
        item,
        alternatives: allItems.filter((i) => i.id !== item.id),
        otherSites,
        inAppMode: task.preferInApp ? "live" : undefined,
        elapsedMs: Date.now() - startedAt,
      },
    },
  };
}

async function discoverSourcesForTask(
  task: DiscoveryTaskState,
  safe: SafeSearch,
  step: StepCallback,
  opts: DiscoveryTurnOptions & { startedAt: number; planDurationMs: number; autoPick?: boolean }
): Promise<DiscoveryTurn> {
  const runSearch = opts.searchFn ?? searchWeb;
  let nextTask = task;
  const planStep: DiscoveryStep = {
    id: "plan",
    label: `Understood goal: ${nextTask.action} ${nextTask.subject}`,
    status: "done",
    detail: nextTask.preferInApp ? "In-app view preferred" : undefined,
    durationMs: opts.planDurationMs,
  };

  // Preserve fixed legal limits & SafeSearch controls.
  if (nextTask.adult) {
    const check = await checkAdultImageRequest(
      `nsfw ${nextTask.subject}`,
      (name) => buildEntityDossier(name, opts.signal),
      `find adult ${nextTask.subject}`
    ).catch(() => ({ allowed: true }));
    if (!check.allowed) {
      return {
        content: (check as { reason?: string }).reason || "I can't look up adult content for that subject.",
        meta: {},
      };
    }
    if (safe !== "off") {
      return {
        content: `SafeSearch is currently set to **${safe}**, so adult sources are hidden. Turn SafeSearch off in Settings and ask again.`,
        meta: {},
      };
    }
  }

  const tSearch = Date.now();
  step({ id: 1, label: `Identifying sources for ${nextTask.subject}`, status: "running", detail: nextTask.siteSearchQuery });

  let bestResults: WebResult[] = [];
  let engines: string[] = [];
  const initialQueries = [
    nextTask.siteSearchQuery,
    `${nextTask.subject} ${nextTask.action} websites`,
  ].filter((q) => !nextTask.failedQueries.includes(q.toLowerCase()));

  for (const query of initialQueries) {
    if (opts.signal?.aborted) break;
    const run = await runSearch(query, {
      safe,
      count: 14,
      chatId: opts.chatId,
      signal: opts.signal,
      checkLinks: false,
    });
    if (run.results.length > bestResults.length) {
      bestResults = run.results;
      engines = run.engines;
    }
    if (toSiteCandidates(bestResults, nextTask).length >= 3) break;
    if (!run.results.length) nextTask = recordFailedQuery(nextTask, query);
  }

  let candidates = toSiteCandidates(bestResults, nextTask);

  // Autonomous query recovery if initial search returned too few sources.
  if (candidates.length === 0 && !opts.signal?.aborted) {
    step({ id: 1, label: "Refining search query automatically", status: "running" });
    const recoveredQueries = await reformulateQueries(nextTask, opts);
    for (const q of recoveredQueries) {
      if (opts.signal?.aborted) break;
      const run = await runSearch(q, {
        safe,
        count: 14,
        chatId: opts.chatId,
        signal: opts.signal,
        checkLinks: false,
      });
      if (run.results.length > bestResults.length) {
        bestResults = run.results;
        engines = run.engines;
      }
      candidates = toSiteCandidates(bestResults, nextTask);
      if (candidates.length >= 2) break;
      nextTask = recordFailedQuery(nextTask, q);
    }
  }

  if (!candidates.length) {
    const suggested = await reformulateQueries(nextTask, opts);
    const failStep: DiscoveryStep = {
      id: "search-sites",
      label: `No live sources answered for "${nextTask.subject}"`,
      status: "error",
      durationMs: Date.now() - tSearch,
    };
    step({ id: 1, label: failStep.label, status: "error" });
    return {
      content: `I couldn't reach live sources for **${nextTask.subject}** right now. Try one of the refined searches below.`,
      meta: {
        discovery: {
          stage: "recovery",
          task: nextTask,
          steps: [planStep, failStep],
          message: `Live search returned no matching sources for "${nextTask.subject}".`,
          suggestedQueries: suggested.length ? suggested : [`${nextTask.subject} sites`, `${nextTask.subject} online`],
          otherSites: [],
          elapsedMs: Date.now() - opts.startedAt,
        },
      },
    };
  }

  step({ id: 2, label: "Evaluating sources", status: "running" });
  const sites = await curateSites(nextTask, candidates, opts);
  const searchStep: DiscoveryStep = {
    id: "search-sites",
    label: `Identified ${sites.length} source${sites.length === 1 ? "" : "s"} for ${nextTask.subject}`,
    status: "done",
    detail: engines.length ? `via ${engines.join(", ")}` : undefined,
    durationMs: Date.now() - tSearch,
  };
  step({ id: 1, label: searchStep.label, status: "done", detail: searchStep.detail });
  step({ id: 2, label: "Prepared source choices", status: "done" });

  // If the user already asked for in-app viewing or auto-pick, proceed straight to exploring the top source!
  if (opts.autoPick || nextTask.preferInApp) {
    return exploreSiteWithRecovery(
      nextTask,
      sites[0],
      sites,
      [planStep, searchStep],
      safe,
      step,
      { ...opts, autoPick: true }
    );
  }

  const steps: DiscoveryStep[] = [
    planStep,
    searchStep,
    {
      id: "prepare-ui",
      label: "Prepared interactive source selector",
      status: "done",
      detail: `${sites.length} ready`,
    },
  ];

  return {
    content: `Choose a source for **${nextTask.subject}** below and I'll pull up picks from it — or let me choose one for you.`,
    meta: {
      discovery: {
        stage: "sites",
        task: nextTask,
        steps,
        sites,
        elapsedMs: Date.now() - opts.startedAt,
      },
    },
  };
}

/**
 * Main entry point for the universal in-chat Discovery Agent.
 */
export async function discoveryTurn(
  content: string,
  history: StoredMessage[],
  safe: SafeSearch,
  step: StepCallback,
  opts: DiscoveryTurnOptions = {}
): Promise<DiscoveryTurn | null> {
  const startedAt = Date.now();
  const action = opts.agentAction;
  const prev = lastDiscoveryCard(history, action?.taskId);

  // 1. Handle explicit structured UI actions (never misinterpreted as a raw search!).
  if (action && prev) {
    if (action.type === "select_source") {
      const pool = prev.stage === "sites" ? prev.sites : prev.otherSites;
      const site = pool.find((s) => s.id === action.siteId);
      if (site) {
        return exploreSiteWithRecovery(prev.task, site, pool, prev.steps, safe, step, { ...opts, startedAt });
      }
    }
    if (action.type === "select_item") {
      if (prev.stage === "items") {
        const item = prev.items.find((i) => i.id === action.itemId);
        if (item) return buildPickedTurn(prev.task, prev.site, item, prev.items, prev.otherSites, prev.steps, startedAt);
      }
      if (prev.stage === "picked") {
        const item = prev.alternatives.find((i) => i.id === action.itemId);
        if (item) {
          return buildPickedTurn(
            prev.task,
            prev.site,
            item,
            [prev.item, ...prev.alternatives],
            prev.otherSites,
            prev.steps,
            startedAt
          );
        }
      }
    }
    if (action.type === "auto_pick") {
      if (prev.stage === "sites" && prev.sites.length > 0) {
        return exploreSiteWithRecovery(prev.task, prev.sites[0], prev.sites, prev.steps, safe, step, {
          ...opts,
          autoPick: true,
          startedAt,
        });
      }
      if (prev.stage === "items" && prev.items.length > 0) {
        const pick = prev.items[Math.floor(Math.random() * Math.min(prev.items.length, 4))];
        return buildPickedTurn(prev.task, prev.site, pick, prev.items, prev.otherSites, prev.steps, startedAt);
      }
    }
    if (action.type === "open_in_app") {
      const updatedTask: DiscoveryTaskState = { ...prev.task, preferInApp: true };
      if (prev.stage === "picked") {
        return buildPickedTurn(updatedTask, prev.site, prev.item, [prev.item, ...prev.alternatives], prev.otherSites, prev.steps, startedAt);
      }
      if (prev.stage === "items" && prev.items.length > 0) {
        const item = prev.items.find((i) => i.url === action.url) ?? prev.items[0];
        return buildPickedTurn(updatedTask, prev.site, item, prev.items, prev.otherSites, prev.steps, startedAt);
      }
    }
    if (action.type === "switch_source") {
      const pool = prev.stage === "sites" ? prev.sites : prev.otherSites;
      if (pool.length > 0) {
        return {
          content: `Pick another source for **${prev.task.subject}** below.`,
          meta: {
            discovery: {
              stage: "sites",
              task: prev.task,
              steps: prev.steps.filter((s) => s.id === "plan" || s.id === "search-sites"),
              sites: pool,
              elapsedMs: Date.now() - startedAt,
            },
          },
        };
      }
    }
    if (action.type === "show_alternatives" && prev.stage === "picked" && prev.alternatives.length > 0) {
      return {
        content: `Here are the other picks on **${prev.site.name}**.`,
        meta: {
          discovery: {
            stage: "items",
            task: prev.task,
            steps: prev.steps.filter((s) => s.id !== "pick-item"),
            site: prev.site,
            items: [prev.item, ...prev.alternatives],
            otherSites: prev.otherSites,
            elapsedMs: Date.now() - startedAt,
          },
        },
      };
    }
    if (action.type === "retry_discovery") {
      const updatedTask: DiscoveryTaskState = {
        ...prev.task,
        siteSearchQuery: action.refinedQuery || `${prev.task.subject} online`,
      };
      return discoverSourcesForTask(updatedTask, safe, step, { ...opts, startedAt, planDurationMs: 0 });
    }
  }

  // 2. Natural-language follow-ups against the active discovery task!
  if (prev) {
    // "on here" / "right here" / "in the app" -> NEVER search literally for "on here"!
    if (isInAppPreference(content)) {
      const updatedTask: DiscoveryTaskState = { ...prev.task, preferInApp: true };
      if (prev.stage === "picked") {
        return buildPickedTurn(updatedTask, prev.site, prev.item, [prev.item, ...prev.alternatives], prev.otherSites, prev.steps, startedAt);
      }
      if (prev.stage === "items" && prev.items.length > 0) {
        return buildPickedTurn(updatedTask, prev.site, prev.items[0], prev.items, prev.otherSites, prev.steps, startedAt);
      }
      if (prev.stage === "sites" && prev.sites.length > 0) {
        return exploreSiteWithRecovery(updatedTask, prev.sites[0], prev.sites, prev.steps, safe, step, {
          ...opts,
          autoPick: true,
          startedAt,
        });
      }
    }

    if (prev.stage === "sites") {
      if (isAutoPickRequest(content) && prev.sites.length > 0) {
        return exploreSiteWithRecovery(prev.task, prev.sites[0], prev.sites, prev.steps, safe, step, {
          ...opts,
          autoPick: true,
          startedAt,
        });
      }
      const site = parseSiteSelection(content, prev.sites);
      if (site) {
        return exploreSiteWithRecovery(prev.task, site, prev.sites, prev.steps, safe, step, { ...opts, startedAt });
      }
    }

    if (prev.stage === "items") {
      if (isSwitchSiteRequest(content) && prev.otherSites.length > 0) {
        return {
          content: `Pick another source for **${prev.task.subject}** below.`,
          meta: {
            discovery: {
              stage: "sites",
              task: prev.task,
              steps: prev.steps.filter((s) => s.id === "plan" || s.id === "search-sites"),
              sites: prev.otherSites,
              elapsedMs: Date.now() - startedAt,
            },
          },
        };
      }
      if (isAutoPickRequest(content) && prev.items.length > 0) {
        const pick = prev.items[Math.floor(Math.random() * Math.min(prev.items.length, 4))];
        return buildPickedTurn(prev.task, prev.site, pick, prev.items, prev.otherSites, prev.steps, startedAt);
      }
      const item = parseItemSelection(content, prev.items);
      if (item) {
        return buildPickedTurn(prev.task, prev.site, item, prev.items, prev.otherSites, prev.steps, startedAt);
      }
      const otherSite = parseSiteSelection(content, prev.otherSites);
      if (otherSite && otherSite.id !== prev.site.id) {
        return exploreSiteWithRecovery(prev.task, otherSite, prev.otherSites, prev.steps, safe, step, { ...opts, startedAt });
      }
    }

    if (prev.stage === "picked") {
      if (isSwitchSiteRequest(content) && prev.otherSites.length > 0) {
        return {
          content: `Pick another source for **${prev.task.subject}** below.`,
          meta: {
            discovery: {
              stage: "sites",
              task: prev.task,
              steps: prev.steps.filter((s) => s.id === "plan" || s.id === "search-sites"),
              sites: prev.otherSites,
              elapsedMs: Date.now() - startedAt,
            },
          },
        };
      }
      if (isPickAnotherRequest(content) && prev.alternatives.length > 0) {
        return {
          content: `Here are the other picks on **${prev.site.name}**.`,
          meta: {
            discovery: {
              stage: "items",
              task: prev.task,
              steps: prev.steps.filter((s) => s.id !== "pick-item"),
              site: prev.site,
              items: [prev.item, ...prev.alternatives],
              otherSites: prev.otherSites,
              elapsedMs: Date.now() - startedAt,
            },
          },
        };
      }
      const altPick = parseItemSelection(content, prev.alternatives);
      if (altPick) {
        return buildPickedTurn(
          prev.task,
          prev.site,
          altPick,
          [prev.item, ...prev.alternatives],
          prev.otherSites,
          prev.steps,
          startedAt
        );
      }
    }
  }

  // 3. Fresh discovery request (or contextual refinement): pre-check -> LLM classifier prompt.
  if (!looksLikeDiscoveryIntent(content)) return null;

  const tPlan = Date.now();
  step({ id: 0, label: "Understanding the request", status: "running" });

  let task: DiscoveryTaskState | null = null;
  let llmDeclined = false;
  const runComplete = opts.completeFn ?? complete;
  try {
    const sig = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000);
    const contextHint = prev
      ? `\nActive task: ${JSON.stringify({ action: prev.task.action, subject: prev.task.subject, stage: prev.stage })}`
      : "";
    const res = await runComplete(
      [
        { role: "system", content: DISCOVERY_CLASSIFIER_PROMPT },
        { role: "user", content: `${content}${contextHint}` },
      ],
      { provider: opts.provider, signal: sig, json: true, fast: true, maxTokens: 280, thinking: "off" }
    );
    const classified = parseClassifiedIntent(res.text, content, prev?.task);
    if (classified?.intent === "none") {
      llmDeclined = true;
    } else if (classified) {
      task = {
        taskId: prev && classified.intent === "refine" ? prev.task.taskId : newId("dt_"),
        originalGoal: content.trim().slice(0, 200),
        action: classified.action,
        subject: classified.subject,
        siteSearchQuery: classified.siteSearchQuery,
        itemSearchHint: classified.itemSearchHint,
        adult: classified.adult,
        preferInApp: classified.preferInApp,
        failedQueries: prev && classified.intent === "refine" ? prev.task.failedQueries : [],
        failedDomains: prev && classified.intent === "refine" ? prev.task.failedDomains : [],
      };
    }
  } catch {
    // Fall back to deterministic task extraction.
  }

  if (llmDeclined) return null;
  if (!task) task = fallbackDiscoveryTask(content, newId("dt_"));
  if (!task) return null;

  const planDurationMs = Date.now() - tPlan;
  step({ id: 0, label: `Understood goal: ${task.action} ${task.subject}`, status: "done" });

  return discoverSourcesForTask(task, safe, step, { ...opts, startedAt, planDurationMs });
}
