import { describe, expect, it, vi } from "vitest";
import { resolveImages, type EnrichStats } from "@/lib/server/ui-enrich";
import { validateUINode } from "@/lib/ui-schema";

vi.mock("@/lib/server/images", () => ({
  searchMultiEngineImages: vi.fn(async () => ({ images: [] })),
}));

vi.mock("@/lib/server/gallery-images", () => ({
  sameImage: () => false,
  verifyImageUrl: vi.fn(async () => null),
  verifyGalleryImages: async function* () {
    // No server-verified images returned (simulates hosted scraper block / rate-limit)
  },
}));

describe("resolveImages — gallery preservation", () => {
  it("preserves gallery items, links, and imageQuery when server-side image verification finds nothing", async () => {
    const nodes = [
      {
        type: "stack",
        children: [
          { type: "text", content: "Below is a curated gallery of images with accompanying links." },
          {
            type: "gallery",
            title: "Popular Anime",
            items: [
              { title: "Spy x Family", imageQuery: "Spy x Family anime key visual", sourceUrl: "https://www.crunchyroll.com/series/spy-x-family" },
              { title: "Frieren: Beyond Journey's End", sourceUrl: "https://myanimelist.net/anime/52991" },
            ],
          },
        ],
      },
    ];
    const stats: EnrichStats = { images: 0, droppedImages: 0, droppedFacts: [], inventedUrls: 0 };

    await resolveImages(nodes, { store: async () => "/api/uploads/mock" }, stats);

    const gallery = (nodes[0].children as Record<string, unknown>[])[1] as {
      type: string;
      items: Array<Record<string, unknown>>;
    };
    expect(gallery.items).toHaveLength(2);
    expect(gallery.items[0].imageQuery).toBe("Spy x Family anime key visual");
    expect(gallery.items[0].sourceUrl).toBe("https://www.crunchyroll.com/series/spy-x-family");
    // Missing imageQuery fell back to the item's title instead of dropping the item
    expect(gallery.items[1].imageQuery).toBe("Frieren: Beyond Journey's End");
    expect(gallery.items[1].sourceUrl).toBe("https://myanimelist.net/anime/52991");
    // Internal marker must never leak into serialized UI JSON
    expect("serverUnverified" in gallery.items[0]).toBe(false);
    expect("serverUnverified" in gallery.items[1]).toBe(false);

    // Must remain valid under validateUINode so the frontend never drops the gallery
    const validated = validateUINode(nodes[0]);
    expect(validated).not.toBeNull();
    expect(JSON.stringify(validated)).toContain("Spy x Family");
    expect(JSON.stringify(validated)).toContain("https://www.crunchyroll.com/series/spy-x-family");
  });

  it("keeps link-bearing gallery items even when other items already have verified images", async () => {
    const nodes = [
      {
        type: "gallery",
        title: "Mixed",
        items: [
          { title: "Already stored", imageUrl: "/api/uploads/existing" },
          { title: "Unverified with link", imageQuery: "Chainsaw Man", sourceUrl: "https://example.com/csm" },
          { title: "Unverified without link", imageQuery: "No link item" },
        ],
      },
    ];
    const stats: EnrichStats = { images: 0, droppedImages: 0, droppedFacts: [], inventedUrls: 0 };

    await resolveImages(nodes, { store: async () => "/api/uploads/mock" }, stats);

    const items = (nodes[0] as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((i) => i.title)).toEqual(["Already stored", "Unverified with link"]);
    expect(items[1].sourceUrl).toBe("https://example.com/csm");
    expect(items[1].imageQuery).toBe("Chainsaw Man");
  });
});
