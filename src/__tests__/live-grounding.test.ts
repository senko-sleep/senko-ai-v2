import { describe, expect, it, vi } from "vitest";
import {
  buildLiveSearchQuery,
  gatherLiveGroundingNote,
  needsLiveWebGrounding,
  type GroundedNewsItem,
} from "@/lib/server/grounding";
import type { SearchRun } from "@/lib/server/web-search";

describe("needsLiveWebGrounding", () => {
  it("detects upcoming release, season, and current-status questions", () => {
    expect(needsLiveWebGrounding("when is the next spy x family season coming out")).toBe(true);
    expect(needsLiveWebGrounding("did spy x family season 3 come out yet?")).toBe(true);
    expect(needsLiveWebGrounding("what is the latest version of Next.js")).toBe(true);
    expect(needsLiveWebGrounding("who is the current president of France")).toBe(true);
    expect(needsLiveWebGrounding("any updates on Hollow Knight Silksong")).toBe(true);
    expect(needsLiveWebGrounding("what happened to GTA 6")).toBe(true);
    expect(needsLiveWebGrounding("best anime of 2026")).toBe(true);
    expect(needsLiveWebGrounding("who won the World Series")).toBe(true);
    expect(needsLiveWebGrounding("is One Piece still airing")).toBe(true);
  });

  it("does not trigger on greetings, pure clock/date, timeless questions, or creative writing", () => {
    expect(needsLiveWebGrounding("hi")).toBe(false);
    expect(needsLiveWebGrounding("how are you doing")).toBe(false);
    expect(needsLiveWebGrounding("what time is it")).toBe(false);
    expect(needsLiveWebGrounding("what is today's date?")).toBe(false);
    expect(needsLiveWebGrounding("who is Anya Forger")).toBe(false);
    expect(needsLiveWebGrounding("explain how recursion works")).toBe(false);
    expect(needsLiveWebGrounding("write me a poem about the latest snow")).toBe(false);
  });
});

describe("buildLiveSearchQuery", () => {
  it("strips conversational filler and trailing punctuation", () => {
    expect(buildLiveSearchQuery("hey senko, can you tell me when is the next spy x family season coming out please?", 2026)).toBe(
      "when is the next spy x family season coming out"
    );
    expect(buildLiveSearchQuery("when is the next spy x family season coming out", 2026)).toBe(
      "when is the next spy x family season coming out"
    );
  });

  it("anchors 'new / today / trending / currently' queries to the current year when no year is given", () => {
    expect(buildLiveSearchQuery("whats the new hip anime today", 2026)).toBe("whats the new hip anime today 2026");
    expect(buildLiveSearchQuery("best anime airing right now", 2026)).toBe("best anime airing right now 2026");
    expect(buildLiveSearchQuery("best anime of 2026", 2026)).toBe("best anime of 2026");
  });
});

describe("gatherLiveGroundingNote — time-sensitive web grounding", () => {
  it("injects live web results and dated news headlines for release-date questions", async () => {
    const searchFn = vi.fn(async (): Promise<SearchRun> => ({
      results: [
        {
          title: "Spy x Family Season 3 premiered in October 2025",
          url: "https://www.animenewsnetwork.com/news/spy-x-family-s3",
          snippet: "Spy x Family Season 3 aired in Fall 2025; no Season 4 release date has been announced yet.",
          source: "animenewsnetwork.com",
          engines: ["bing"],
          category: "general",
          link: "unchecked",
        },
      ],
      engines: ["bing"],
      attempts: [{ engine: "bing", count: 1, relevant: 1, ms: 40 }],
      hiddenAdult: 0,
    }));
    const newsFn = vi.fn(async (): Promise<GroundedNewsItem[]> => [
      {
        title: "Spy x Family Season 4 Status After Season 3 Finale",
        source: "Anime News Network",
        publishedAt: "Thu, 15 Jan 2026",
        url: "https://news.google.com/articles/spy-x-family-s4",
      },
    ]);
    const steps: { label: string; status: string }[] = [];

    const note = await gatherLiveGroundingNote(
      "when is the next spy x family season coming out",
      undefined,
      (s) => steps.push({ label: s.label, status: s.status }),
      { searchFn, newsFn }
    );

    expect(searchFn).toHaveBeenCalledTimes(1);
    expect(newsFn).toHaveBeenCalledTimes(1);
    expect(note).toContain("[LIVE WEB GROUNDING");
    expect(note).toContain("October 2025");
    expect(note).toContain("Spy x Family Season 4 Status After Season 3 Finale");
    expect(note).toContain("Thu, 15 Jan 2026");
    expect(note).toMatch(/Do NOT rely on outdated training-data dates/i);
    expect(steps.some((s) => s.status === "done" && s.label.includes("2 live sources"))).toBe(true);
  });

  it("returns an explicit anti-hallucination notice when live search returns nothing", async () => {
    const searchFn = vi.fn(async (): Promise<SearchRun> => ({
      results: [],
      engines: [],
      attempts: [],
      hiddenAdult: 0,
    }));
    const newsFn = vi.fn(async (): Promise<GroundedNewsItem[]> => []);

    const note = await gatherLiveGroundingNote(
      "when is the next spy x family season coming out",
      undefined,
      undefined,
      { searchFn, newsFn }
    );

    expect(note).toContain("[LIVE WEB GROUNDING UNAVAILABLE");
    expect(note).toMatch(/Do NOT present outdated release dates/i);
  });

  it("skips web search for timeless conversational messages", async () => {
    const searchFn = vi.fn();
    const newsFn = vi.fn();

    const note = await gatherLiveGroundingNote(
      "explain how recursion works",
      undefined,
      undefined,
      { searchFn, newsFn }
    );

    expect(note).toBe("");
    expect(searchFn).not.toHaveBeenCalled();
    expect(newsFn).not.toHaveBeenCalled();
  });

  it("respects SENKO_DISABLE_WEB_GROUNDING=1", async () => {
    const prev = process.env.SENKO_DISABLE_WEB_GROUNDING;
    process.env.SENKO_DISABLE_WEB_GROUNDING = "1";
    const searchFn = vi.fn();
    try {
      const note = await gatherLiveGroundingNote(
        "when is the next spy x family season coming out",
        undefined,
        undefined,
        { searchFn }
      );
      expect(note).toBe("");
      expect(searchFn).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.SENKO_DISABLE_WEB_GROUNDING;
      else process.env.SENKO_DISABLE_WEB_GROUNDING = prev;
    }
  });
});
