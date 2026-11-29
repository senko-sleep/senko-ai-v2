import { describe, expect, it } from "vitest";
import {
  fallbackDiscoveryTask,
  isInAppPreference,
  looksLikeDiscoveryIntent,
  parseClassifiedIntent,
} from "@/lib/discovery/intent";
import { discoveryTurn } from "@/lib/server/discovery-reply";
import { detectSearchRequest } from "@/lib/search/intent";
import type { StoredMessage } from "@/lib/server/chats";
import type { SearchRun } from "@/lib/server/web-search";
import type { SearchCategory } from "@/lib/search/types";
import type { DiscoveryCard } from "@/lib/discovery/types";

function makeSearchRun(results: { title: string; url: string; snippet?: string; category?: SearchCategory }[]): SearchRun {
  return {
    results: results.map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.snippet || "",
      source: new URL(r.url).hostname,
      engines: ["bing"],
      category: r.category || "general",
      engine: "bing",
      link: "ok" as const,
    })),
    engines: ["bing"],
    attempts: [{ engine: "bing", count: results.length, relevant: results.length, ms: 1 }],
    hiddenAdult: 0,
  };
}

function assistantMsg(discovery: DiscoveryCard): StoredMessage {
  return {
    id: "m_prev",
    role: "assistant",
    content: "previous turn",
    imageIds: [],
    meta: { discovery },
    createdAt: new Date().toISOString(),
  };
}

const noopStep = () => {};

describe("universal discovery agent intent & contextual intelligence", () => {
  it("triggers across diverse categories without hardcoding to a single type", () => {
    expect(looksLikeDiscoveryIntent("i wanna read a hentai")).toBe(true);
    expect(looksLikeDiscoveryIntent("i wanna watch an anime")).toBe(true);
    expect(looksLikeDiscoveryIntent("i want to play a browser game")).toBe(true);
    expect(looksLikeDiscoveryIntent("find me a sci-fi book to read")).toBe(true);
    expect(looksLikeDiscoveryIntent("let's watch a horror movie")).toBe(true);
    expect(looksLikeDiscoveryIntent("i wanna listen to lo-fi radio")).toBe(true);
    expect(looksLikeDiscoveryIntent("recommend me an anime")).toBe(true);
    expect(looksLikeDiscoveryIntent("suggest a good book")).toBe(true);

    // Non-discovery requests stay out of the discovery path
    expect(looksLikeDiscoveryIntent("what is anime?")).toBe(false);
    expect(looksLikeDiscoveryIntent("send me pics of spy x family")).toBe(false);
    expect(looksLikeDiscoveryIntent("build me an anime tracker app")).toBe(false);
  });

  it("recognizes in-app phrases ('on here') and never treats them as literal web searches", () => {
    expect(isInAppPreference("on here")).toBe(true);
    expect(isInAppPreference("can I watch it right here?")).toBe(true);
    expect(isInAppPreference("open it in the app")).toBe(true);
    expect(detectSearchRequest("on here")).toBeNull();
    expect(detectSearchRequest("right here")).toBeNull();
    expect(detectSearchRequest("read it on here")).toBeNull();
  });

  it("parses structured classifier JSON and preserves fallback task planning", () => {
    const classified = parseClassifiedIntent(
      JSON.stringify({
        intent: "discover",
        action: "watch",
        subject: "anime",
        siteSearchQuery: "best free anime streaming sites",
        itemSearchHint: "popular anime episodes",
        preferInApp: false,
        adult: false,
      }),
      "i wanna watch an anime"
    );
    expect(classified).toMatchObject({
      intent: "discover",
      action: "watch",
      subject: "anime",
      adult: false,
    });

    const fallback = fallbackDiscoveryTask("i wanna read a hentai", "dt_1");
    expect(fallback).toMatchObject({
      action: "read",
      subject: "hentai",
      adult: true,
    });
    expect(fallbackDiscoveryTask("recommend me an anime", "dt_2")?.subject).toBe("anime");
  });

  it("runs full multi-turn flow: discover sources -> select source via structured action -> 'on here' in-app pick", async () => {
    const searchFn = async (query: string) => {
      if (query.startsWith("site:hianime.to")) {
        return makeSearchRun([
          { title: "Spy x Family Episode 1 - HiAnime", url: "https://hianime.to/watch/spy-x-family-1", snippet: "Watch Spy x Family sub/dub" },
          { title: "Frieren: Beyond Journey's End", url: "https://hianime.to/watch/frieren-2", snippet: "Fantasy adventure anime" },
        ]);
      }
      return makeSearchRun([
        { title: "HiAnime - Watch Anime Free", url: "https://hianime.to/", snippet: "Stream subbed and dubbed anime" },
        { title: "Crunchyroll - Official Anime", url: "https://www.crunchyroll.com/", snippet: "Official anime catalog" },
      ]);
    };
    const completeFn = async () => ({
      provider: "test",
      providerLabel: "Test",
      model: "test-1",
      text: JSON.stringify({
        intent: "discover",
        action: "watch",
        subject: "anime",
        siteSearchQuery: "best anime streaming websites",
        itemSearchHint: "popular anime",
        preferInApp: false,
        adult: false,
      }),
    });

    // Turn 1: Fresh anime discovery
    const turn1 = await discoveryTurn("i wanna watch an anime", [], "off", noopStep, {
      searchFn: searchFn as never,
      completeFn: completeFn as never,
    });
    expect(turn1?.meta.discovery?.stage).toBe("sites");
    const sitesCard = turn1!.meta.discovery!;
    expect(sitesCard.stage === "sites" && sitesCard.sites.length).toBeGreaterThanOrEqual(2);

    // Turn 2: Structured UI action selects HiAnime
    const chosenSite = sitesCard.stage === "sites" ? sitesCard.sites[0] : null;
    expect(chosenSite).toBeTruthy();
    const turn2 = await discoveryTurn(
      `Use ${chosenSite!.name}`,
      [assistantMsg(sitesCard)],
      "off",
      noopStep,
      {
        agentAction: { type: "select_source", taskId: sitesCard.task.taskId, siteId: chosenSite!.id, label: `Use ${chosenSite!.name}` },
        searchFn: searchFn as never,
        completeFn: completeFn as never,
      }
    );
    expect(turn2?.meta.discovery?.stage).toBe("items");
    const itemsCard = turn2!.meta.discovery!;
    expect(itemsCard.stage === "items" && itemsCard.items.length).toBe(2);

    // Turn 3: Ambiguous follow-up "on here" -> preserves task context and prepares in-app view without searching "on here"!
    const turn3 = await discoveryTurn("on here", [assistantMsg(itemsCard)], "off", noopStep, {
      searchFn: searchFn as never,
      completeFn: completeFn as never,
    });
    expect(turn3?.meta.discovery?.stage).toBe("picked");
    if (turn3?.meta.discovery?.stage === "picked") {
      expect(turn3.meta.discovery.task.preferInApp).toBe(true);
      expect(turn3.meta.discovery.inAppMode).toBe("live");
      expect(turn3.meta.discovery.item.url).toContain("hianime.to/watch/");
    }
  });

  it("autonomously falls back to the next source when the selected source yields zero results", async () => {
    const attemptedQueries: string[] = [];
    const searchFn = async (query: string) => {
      attemptedQueries.push(query);
      if (query.includes("empty-source.example")) {
        return makeSearchRun([]);
      }
      if (query.includes("working-source.example")) {
        return makeSearchRun([
          { title: "Dune (1965) Full Text", url: "https://working-source.example/books/dune", snippet: "Classic sci-fi novel" },
          { title: "Foundation - Isaac Asimov", url: "https://working-source.example/books/foundation", snippet: "Galactic Empire saga" },
        ]);
      }
      return makeSearchRun([]);
    };

    const prevSitesCard: DiscoveryCard = {
      stage: "sites",
      task: {
        taskId: "dt_books",
        originalGoal: "i wanna read a sci-fi book",
        action: "read",
        subject: "sci-fi book",
        siteSearchQuery: "best sci-fi book reading websites",
        itemSearchHint: "popular sci-fi books",
        adult: false,
        failedQueries: [],
        failedDomains: [],
      },
      steps: [{ id: "plan", label: "Understood goal: read sci-fi book", status: "done" }],
      sites: [
        { id: "site-1", name: "Empty Source", domain: "empty-source.example", url: "https://empty-source.example", blurb: "First source" },
        { id: "site-2", name: "Working Source", domain: "working-source.example", url: "https://working-source.example", blurb: "Second source" },
      ],
    };

    const turn = await discoveryTurn(
      "Use Empty Source",
      [assistantMsg(prevSitesCard)],
      "off",
      noopStep,
      {
        agentAction: { type: "select_source", taskId: "dt_books", siteId: "site-1", label: "Use Empty Source" },
        searchFn: searchFn as never,
      }
    );

    expect(turn?.meta.discovery?.stage).toBe("items");
    if (turn?.meta.discovery?.stage === "items") {
      // Automatically recovered onto the working source and recorded the failed domain!
      expect(turn.meta.discovery.site.domain).toBe("working-source.example");
      expect(turn.meta.discovery.task.failedDomains).toContain("empty-source.example");
      expect(turn.meta.discovery.items).toHaveLength(2);
    }
    expect(attemptedQueries.some((q) => q.includes("working-source.example"))).toBe(true);
  });

  it("uses a typed open-in-app action against the active result instead of searching its label", async () => {
    const site = { id: "site-1", name: "Reader", domain: "reader.example", url: "https://reader.example", blurb: "A reader" };
    const item = { id: "item-1", title: "A Good Book", url: "https://reader.example/book/1", domain: "reader.example" };
    const card: DiscoveryCard = {
      stage: "items",
      task: {
        taskId: "dt_open",
        originalGoal: "read a book",
        action: "read",
        subject: "book",
        siteSearchQuery: "book reader sites",
        itemSearchHint: "popular books",
        adult: false,
        failedQueries: [],
        failedDomains: [],
      },
      steps: [{ id: "plan", label: "Understood", status: "done" }],
      site,
      items: [item],
      otherSites: [],
    };
    const turn = await discoveryTurn("Open A Good Book in app", [assistantMsg(card)], "off", noopStep, {
      agentAction: { type: "open_in_app", taskId: "dt_open", url: item.url, title: item.title, label: "Open A Good Book in app" },
    });
    expect(turn?.meta.discovery?.stage).toBe("picked");
    if (turn?.meta.discovery?.stage === "picked") {
      expect(turn.meta.discovery.item.url).toBe(item.url);
      expect(turn.meta.discovery.task.preferInApp).toBe(true);
      expect(turn.meta.discovery.inAppMode).toBe("live");
    }
  });

  it("respects SafeSearch for adult discovery requests", async () => {
    const completeFn = async () => ({
      provider: "test",
      providerLabel: "Test",
      model: "test-1",
      text: JSON.stringify({
        intent: "discover",
        action: "read",
        subject: "hentai",
        siteSearchQuery: "best free hentai manga sites",
        itemSearchHint: "popular doujinshi",
        preferInApp: false,
        adult: true,
      }),
    });

    const blocked = await discoveryTurn("i wanna read a hentai", [], "strict", noopStep, {
      completeFn: completeFn as never,
    });
    expect(blocked?.content).toMatch(/SafeSearch/i);
    expect(blocked?.meta.discovery).toBeUndefined();
  });
});
