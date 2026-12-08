import { describe, it, expect, vi, afterEach } from "vitest";
import {
  detectImageFollowUp,
  detectImageIntentQuery,
  extractRequestedImageCount,
  googleImagesConfigured,
  isValidImageUrl,
  searchMultiEngineImages,
  type ScrapedImage,
} from "@/lib/server/images";
import { selectUniqueRelevantImages } from "@/lib/image-selection";
import { relevantImageCandidates } from "@/lib/server/gallery-images";
import { resetCseQuota } from "@/lib/server/google-cse";

const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; vi.unstubAllGlobals(); resetCseQuota(); });

describe("Google Images engine (Programmable Search JSON API)", () => {
  it("is off until a key and search engine id are configured", () => {
    delete process.env.GOOGLE_CSE_KEY; delete process.env.GOOGLE_SEARCH_API_KEY;
    delete process.env.GOOGLE_CSE_ID; delete process.env.GOOGLE_SEARCH_ENGINE_ID;
    expect(googleImagesConfigured()).toBe(false);
    process.env.GOOGLE_CSE_KEY = "k"; process.env.GOOGLE_CSE_ID = "cx";
    expect(googleImagesConfigured()).toBe(true);
  });

  it("returns image results from the official API with their source pages", async () => {
    process.env.GOOGLE_CSE_KEY = "test-key";
    process.env.GOOGLE_CSE_ID = "test-cx";
    process.env.SENKO_DISABLE_IMAGE_ENGINES = "bing,ddg,wallhaven,booru,gallery,reddit,wikimedia,openverse,proxy";
    delete process.env.SEARCH_API_URL;
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      const start = Number(new URL(url).searchParams.get("start"));
      return new Response(JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => ({
        link: `https://img.example.com/anya-${start + i}.jpg`, title: `Anya Forger ${start + i}`, image: { contextLink: `https://example.com/page-${start + i}` },
      })) }), { status: 200 });
    }));
    const res = await searchMultiEngineImages("Anya Forger", 1, 50);
    expect(calls.every((u) => u.startsWith("https://customsearch.googleapis.com/customsearch/v1?") && u.includes("searchType=image") && u.includes("cx=test-cx"))).toBe(true);
    expect(calls).toHaveLength(3);
    expect(res.images).toHaveLength(30);
    expect(res.stats.google).toBe(30);
    expect(res.images[0]).toMatchObject({ url: "https://img.example.com/anya-1.jpg", source: "https://example.com/page-1", engine: "google" });
  });

  it("uses only enough API pages for the requested batch size", async () => {
    process.env.GOOGLE_CSE_KEY = "test-key";
    process.env.GOOGLE_CSE_ID = "test-cx";
    process.env.SENKO_DISABLE_IMAGE_ENGINES = "bing,ddg,wallhaven,booru,gallery,reddit,wikimedia,openverse,proxy";
    delete process.env.SEARCH_API_URL;
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      const start = Number(new URL(url).searchParams.get("start"));
      return new Response(JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => ({ link: `https://img.example.com/${start + i}.jpg` })) }), { status: 200 });
    }));
    const res = await searchMultiEngineImages("Anya Forger", 1, 20);
    expect(calls).toHaveLength(2);
    expect(res.images).toHaveLength(20);
  });

  it("an engine outage leaves the others working", async () => {
    process.env.SENKO_DISABLE_IMAGE_ENGINES = "google,bing,ddg,wallhaven,booru,gallery,reddit,openverse,proxy";
    delete process.env.SEARCH_API_URL;
    const commons = { query: { pages: { 1: { title: "File:Eiffel Tower at night.jpg", imageinfo: [{ url: "https://upload.wikimedia.org/orig.jpg", thumburl: "https://upload.wikimedia.org/thumb/1280px.jpg", descriptionurl: "https://commons.wikimedia.org/wiki/File:x" }] } } } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(commons), { status: 200 })));
    const res = await searchMultiEngineImages("Eiffel Tower", 1, 20);
    // Web-sized rendition, not the multi-megabyte original.
    expect(res.images[0].url).toBe("https://upload.wikimedia.org/thumb/1280px.jpg");
  });
});

describe("collage relevance", () => {
  const img = (alt: string): ScrapedImage => ({ url: `https://x.test/${encodeURIComponent(alt)}.jpg`, alt, source: "", engine: "wikimedia" });

  it("names must match every word", () => {
    const out = relevantImageCandidates("Anya Forger", [img("Anya Forger smiling"), img("Anya Taylor-Joy"), img("Loid Forger")]);
    expect(out.map((i) => i.alt)).toEqual(["Anya Forger smiling"]);
  });

  it("longer descriptive searches allow one missing word, ranked after full matches", () => {
    const out = relevantImageCandidates("Eiffel Tower at night", [img("Eiffel Tower in spring"), img("Eiffel Tower lit at night"), img("Paris at night")]);
    expect(out.map((i) => i.alt)).toEqual(["Eiffel Tower lit at night", "Eiffel Tower in spring"]);
  });
});

describe("image URL quality and adult-query filtering", () => {
  it("rejects blurred preview thumbnails and non-image video files", () => {
    expect(isValidImageUrl("https://external-preview.redd.it/abc.jpg?blur=40&format=pjpg&auto=webp")).toBe(false);
    expect(isValidImageUrl("https://cdn.donmai.us/original/b1/45/sample.mp4")).toBe(false);
    expect(isValidImageUrl("https://cdn.donmai.us/original/b1/45/sample.webm?v=1")).toBe(false);
    expect(isValidImageUrl("https://cdn.donmai.us/original/b1/45/sample.gif")).toBe(true);
    expect(isValidImageUrl("https://i.redd.it/clean-image.jpg")).toBe(true);
  });

  it("filters out SFW reaction-GIF/stock hosts on explicit adult queries", async () => {
    process.env.GOOGLE_CSE_KEY = "test-key";
    process.env.GOOGLE_CSE_ID = "test-cx";
    process.env.SENKO_DISABLE_IMAGE_ENGINES = "bing,ddg,wallhaven,booru,gallery,reddit,wikimedia,openverse,proxy";
    delete process.env.SEARCH_API_URL;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      items: [
        { link: "https://media1.tenor.com/m/abc/meme.gif", title: "Meme GIF | Tenor", image: { contextLink: "https://tenor.com/search/test" } },
        { link: "https://i.pinimg.com/474x/34/1d/1e/341d1ee8a2b2598fe844db8ebc82512a.jpg", title: "Scissors Scissoring GIF | Gifs, Tesoura", image: { contextLink: "https://www.pinterest.com/pin/123" } },
        { link: "https://i.ytimg.com/vi/abc/maxresdefault.jpg", title: "YouTube thumb", image: { contextLink: "https://www.youtube.com/watch?v=abc" } },
        { link: "https://external-preview.redd.it/xyz.jpg?blur=40&auto=webp", title: "Blurred", image: { contextLink: "https://www.reddit.com/r/test" } },
        { link: "https://cdn.adult-example.com/real.gif", title: "Scissoring Porn GIF", image: { contextLink: "https://adult-example.com/1" } },
      ],
    }), { status: 200 })));

    const res = await searchMultiEngineImages("scissoring gifs porn", 1, 10, undefined, "off");
    expect(res.images.map((i) => i.url)).toEqual(["https://cdn.adult-example.com/real.gif"]);
  });

  it("filters out irrelevant results, editorial banners, and tiny thumbnails", () => {
    const candidates: ScrapedImage[] = [
      { url: "https://post.greatist.com/wp-content/uploads/137040-scissoring-1200x628-facebook-1200x628.jpg", alt: "Scissoring: Benefits and Tips", source: "https://greatist.com/happiness/scissoring", engine: "bing" },
      { url: "https://www.thepinknews.com/wp-content/uploads/Untitled-design.jpg?resize=70", alt: "What is scissoring?", source: "https://thepinknews.com/scissoring", engine: "bing" },
      { url: "https://robertyarde.com/wp-content/uploads/2019/08/Scissors_1080.gif", alt: "Scissors – robertyarde.com", source: "https://robertyarde.com/portfolio-items/scissors/", engine: "bing" },
      { url: "https://cdn.example.com/orc-monster.jpg", alt: "Orc warrior fantasy", source: "https://example.com/orc", engine: "bing" },
      { url: "https://cdn.donmai.us/original/abc.gif", alt: "2boys, animal_ears, bald", source: "https://danbooru.donmai.us/posts/1", engine: "danbooru" },
      { url: "https://s2.pictoa.com/media/scissoring-1.gif", alt: "Scissoring GIF #1", source: "https://pictoa.com/albums/scissoring", engine: "bing" },
      { url: "https://ist7-1.filesor.com/Lesbian-scissoring-04.gif", alt: "Scissor | Pimpandhost", source: "https://pimpandhost.com/s/scissor", engine: "bing" },
      { url: "https://imagex1.sx.cdn.live/images/22304757.gif?width=620", alt: "Scissoring clip", source: "https://sex.com/pin/scissoring", engine: "bing" },
    ];

    const out = selectUniqueRelevantImages("scissoring gifs porn", candidates, { seed: "seed-a", limit: 10 });
    expect(out.map((i) => i.url)).toHaveLength(3);
    expect(out.every((i) => i.url.endsWith(".gif") || i.url.includes(".gif?"))).toBe(true);
    expect(out.some((i) => i.url.includes("greatist.com") || i.url.includes("thepinknews.com") || i.url.includes("donmai.us") || i.url.includes("robertyarde.com") || i.url.includes("orc"))).toBe(false);
  });

  it("produces unique selections for different seeds while staying deterministic for the same seed and excluding prior URLs", () => {
    const candidates: ScrapedImage[] = Array.from({ length: 12 }, (_, i) => ({
      url: `https://host${i}.example.com/cyberpunk-city-${i}.jpg`,
      alt: `Cyberpunk city neon night #${i}`,
      source: `https://host${i}.example.com/gallery/${i}`,
      engine: "google",
    }));

    const a1 = selectUniqueRelevantImages("cyberpunk city", candidates, { seed: "msg-1", limit: 4 }).map((i) => i.url);
    const a2 = selectUniqueRelevantImages("cyberpunk city", candidates, { seed: "msg-1", limit: 4 }).map((i) => i.url);
    const b1 = selectUniqueRelevantImages("cyberpunk city", candidates, { seed: "msg-2", limit: 4 }).map((i) => i.url);
    const noRepeat = selectUniqueRelevantImages("cyberpunk city", candidates, { seed: "msg-3", limit: 4, excludeUrls: a1 }).map((i) => i.url);

    expect(a1).toEqual(a2);
    expect(a1).not.toEqual(b1);
    expect(noRepeat.every((u) => !a1.includes(u))).toBe(true);
  });

  it("extracts requested image counts, strips quantity noise from search queries, and detects follow-ups", () => {
    expect(detectImageIntentQuery("images of scissoring gifs porn about 20 of em")).toBe("scissoring gifs porn");
    expect(extractRequestedImageCount("images of scissoring gifs porn about 20 of em")).toBe(20);
    expect(extractRequestedImageCount("hm 20 of them not just 4")).toBe(20);
    expect(extractRequestedImageCount("show me fnf rule 34 images")).toBeUndefined();
    expect(detectImageFollowUp("hm 20 of them not just 4", "scissoring gifs porn")).toBe("scissoring gifs porn");
    expect(detectImageFollowUp("more please", "scissoring gifs porn")).toBe("scissoring gifs porn");
    expect(detectImageFollowUp("what is the weather today", "scissoring gifs porn")).toBeUndefined();
  });

  it("deduplicates cross-CDN mirror URLs and blocks SFW Reddit wrestling/homonym posts on adult queries", () => {
    const candidates: ScrapedImage[] = [
      { url: "https://s2.pictoa.com/media/galleries/294/abc.gif", alt: "Scissoring Porn GIF", source: "https://pictoa.com/1", engine: "bing" },
      { url: "https://t1.pictoa.com/media/galleries/294/abc.gif", alt: "Scissoring Porn GIF", source: "https://pictoa.com/1", engine: "bing" },
      { url: "https://i.redd.it/scissored-hard-v0-123.jpg", alt: "Scissored hard : r/headscissors", source: "https://www.reddit.com/r/headscissors/1", engine: "bing" },
      { url: "https://s2.pictoa.com/media/galleries/294/def.gif", alt: "Scissoring XXX GIF", source: "https://pictoa.com/2", engine: "bing" },
    ];

    const first = selectUniqueRelevantImages("scissoring gifs porn", candidates, { seed: "s1", limit: 10 });
    expect(first).toHaveLength(2);
    expect(first.some((i) => i.url.includes("i.redd.it"))).toBe(false);

    // Excluding the s2 mirror also excludes the t1 mirror on the next turn.
    const second = selectUniqueRelevantImages("scissoring gifs porn", candidates, {
      seed: "s2",
      limit: 10,
      excludeUrls: ["https://s2.pictoa.com/media/galleries/294/abc.gif"],
    });
    expect(second.map((i) => i.url)).toEqual(["https://s2.pictoa.com/media/galleries/294/def.gif"]);
  });
});

describe("image relevance evidence", () => {
  it("demotes images where only the source page mentions the subject", async () => {
    const { scoreImageRelevance } = await import("@/lib/image-selection");
    const q = "spy x family";
    const onTopic = scoreImageRelevance(q, { url: "https://cdn.test/anya-forger-spy-family.jpg", alt: "Anya Forger Spy x Family", source: "https://fan.test/spy-x-family", engine: "bing" });
    const sourceOnly = scoreImageRelevance(q, { url: "https://cdn.test/uploads/woman-apron-kitchen.jpg", alt: "Woman in apron", source: "https://fan.test/spy-x-family/news", engine: "bing" });
    const galleryFill = scoreImageRelevance(q, { url: "https://cdn.test/img/12345.jpg", alt: "spy x family", source: "https://fan.test/spy-x-family", engine: "gallery" });
    expect(onTopic).toBeGreaterThan(0);
    expect(sourceOnly).toBeLessThan(0);
    expect(galleryFill).toBeLessThan(0);
  });

  it("keeps query-filled captions from engines that ranked the result themselves", async () => {
    const { scoreImageRelevance, isSyntheticAlt } = await import("@/lib/image-selection");
    expect(isSyntheticAlt("Spy x Family", "spy x family 1920x1080")).toBe(true);
    expect(isSyntheticAlt("Spy x Family", "Anya from Spy x Family")).toBe(false);
    expect(scoreImageRelevance("spy x family", { url: "https://w.test/full/abc.jpg", alt: "spy x family 1920x1080", source: "https://wallhaven.cc/w/abc", engine: "wallhaven" })).toBeGreaterThan(0);
  });
});
