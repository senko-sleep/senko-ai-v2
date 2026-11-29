import { describe, expect, it } from "vitest";
import {
  buildFallbackImageLayout,
  hasChatLayoutImages,
  injectFallbackChatLayout,
  splitChatLayouts,
  validateChatLayout,
} from "@/lib/chat-layout";
import {
  computeJustifiedWeights,
  packMasonryColumns,
  partitionGridRuns,
  planImageGroup,
  resolveImageAspect,
} from "@/lib/chat-image-layout";
import { extractCodeArtifacts } from "@/components/assistant/workspace-artifacts";

const composition = {
  type: "row", children: [
    { type: "text", text: "## The northern lights\n\nCharged particles light up the sky.", weight: 2 },
    { type: "column", children: [{ type: "image", image: 0, imageQuery: "aurora borealis", caption: "Aurora", aspect: "video" }] },
  ],
};
const fence = (node: unknown) => "```chat-layout\n" + JSON.stringify(node) + "\n```";

describe("conversational layouts", () => {
  it("preserves prose, nested compositions and UI widgets in their original order", () => {
    const parts = splitChatLayouts("Before\n" + fence(composition) + '\n```ui\n{"type":"text","content":"Map details"}\n```\nAfter');
    expect(parts.map((p) => p.kind)).toEqual(["prose", "layout", "prose"]);
    expect(parts[0]).toEqual({ kind: "prose", text: "Before\n" });
    expect(parts[2]).toMatchObject({ text: expect.stringContaining("```ui") });
    expect(hasChatLayoutImages(parts)).toBe(true);
  });

  it("holds incomplete JSON during streaming and renders it once complete", () => {
    const text = "Intro\n" + fence(composition);
    for (let end = text.indexOf("\n", text.indexOf("```")) + 1; end < text.length - 3; end++) {
      expect(splitChatLayouts(text.slice(0, end), true).map((p) => p.kind)).toEqual(["prose", "pending"]);
    }
    expect(splitChatLayouts(text, true)[1].kind).toBe("layout");
    expect(splitChatLayouts("Intro\n```chat-la", true)[1].kind).toBe("pending");
  });

  it("keeps layout examples inside code fences as code", () => {
    const example = "````markdown\n" + fence(composition) + "\n````";
    expect(splitChatLayouts(example)).toEqual([{ kind: "prose", text: example }]);
  });

  it("never exposes malformed or interrupted layout JSON as code", () => {
    expect(splitChatLayouts('```chat-layout\n{"type":broken}\n```')).toEqual([{ kind: "error" }]);
    expect(splitChatLayouts('```chat-layout\n{"type":')).toEqual([{ kind: "error" }]);
    expect(hasChatLayoutImages(splitChatLayouts(fence({ type: "text", text: "Hello" })))).toBe(false);
  });

  it("keeps valid siblings when one generated layout child is invalid", () => {
    const node = validateChatLayout({ type: "row", children: [
      { type: "text", text: "Spy x Family" },
      { type: "image", image: 999 },
      { type: "image", image: 0, alt: "Anya Forger" },
    ] });
    expect(node?.children).toHaveLength(2);
    expect(node?.children?.[0]).toMatchObject({ type: "text", text: "Spy x Family" });
    expect(node?.children?.[1]).toMatchObject({ type: "image", image: 0 });
    expect(validateChatLayout({ type: "image", image: 999, alt: "Anya Forger" })).toMatchObject({
      type: "image", imageQuery: "Anya Forger",
    });
  });

  it("repairs trailing commas and recovers text/image leaves from malformed layout JSON", () => {
    const trailingComma = splitChatLayouts('```chat-layout\n{"type":"text","text":"Hello",}\n```');
    expect(trailingComma[0]).toMatchObject({ kind: "layout", node: { type: "text", text: "Hello" } });

    const malformed = splitChatLayouts('```chat-layout\n{"type":"row","children":[{"type":"text","text":"Hello"},{"type":"image","image":0,"alt":"A cat"},BROKEN]}\n```');
    expect(malformed[0]).toMatchObject({ kind: "layout", node: { type: "column" } });
    expect(hasChatLayoutImages(malformed)).toBe(true);
  });

  it("normalizes common LLM layout variants (arrays, aliases, comments, raw newlines, string indexes)", () => {
    // Top-level array + string image index + alias container + raw newline in string + JS comment
    const raw = [
      "```chat-layout",
      "[",
      '  // Featured hero',
      '  {"type": "photo", "image": "0", "alt": "Loid Forger"},',
      '  {"type": "masonry", "columns": "2", "items": [',
      '    {"type": "image", "index": 1, "alt": "Anya Forger", "caption": "Waku\nwaku!"},',
      '    {"type": "markdown", "content": "Yor Forger"}',
      "  ]}",
      "]",
      "```",
    ].join("\n");
    const parsed = splitChatLayouts(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].kind).toBe("layout");
    expect(hasChatLayoutImages(parsed)).toBe(true);
    if (parsed[0].kind === "layout") {
      expect(parsed[0].node.type).toBe("column");
      expect(parsed[0].node.children?.[0]).toMatchObject({ type: "image", image: 0, alt: "Loid Forger" });
      expect(parsed[0].node.children?.[1]).toMatchObject({ type: "grid", columns: 2 });
    }

    // Multiple adjacent JSON objects in one fence
    const adjacent = splitChatLayouts('```chat-layout\n{"type":"image","image":0,"alt":"Loid"}\n{"type":"image","image":1,"alt":"Anya"}\n```');
    expect(adjacent[0].kind).toBe("layout");
    expect(hasChatLayoutImages(adjacent)).toBe(true);
  });

  it("replaces a broken chat-layout fence with a valid fallback image grid while preserving prose", () => {
    const brokenReply = [
      "Spy x Family!! Okay yes, let me pull up the fam for you~",
      "",
      "```chat-layout",
      '{"type": broken_json',
      "```",
      "",
      "So who's your favorite?",
    ].join("\n");
    const fallback = buildFallbackImageLayout("spy x family characters", [
      { alt: "Loid Forger" },
      { alt: "Anya Forger" },
      { alt: "Yor Forger" },
      { alt: "Bond Forger" },
    ]);
    const repaired = injectFallbackChatLayout(brokenReply, fallback);
    const segments = splitChatLayouts(repaired);
    expect(segments.some((s) => s.kind === "error")).toBe(false);
    expect(hasChatLayoutImages(segments)).toBe(true);
    expect(repaired).toContain("Spy x Family!!");
    expect(repaired).toContain("So who's your favorite?");
  });

  it("bounds model-provided geometry, strips styles and rejects unsafe or excessive trees", () => {
    expect(validateChatLayout({ type: "text", text: "Hello", span: 500, weight: -10, style: { position: "fixed" } })).toMatchObject({ span: 6, weight: 0.25 });
    expect(validateChatLayout({ type: "text", text: "Hello", style: "display:none" })).not.toHaveProperty("style");
    expect(validateChatLayout({ type: "image", imageUrl: "javascript:alert(1)" })).toBeNull();
    expect(validateChatLayout({ type: "image", image: -1 })).toBeNull();
    expect(validateChatLayout({ type: "grid", children: Array(101).fill({ type: "text", text: "Hi" }) })).toBeNull();
    let deep: unknown = { type: "text", text: "Hi" };
    for (let i = 0; i < 10; i++) deep = { type: "column", children: [deep] };
    expect(validateChatLayout(deep)).toBeNull();
  });

  it("does not turn conversation composition into a workspace coding job", () => {
    expect(extractCodeArtifacts([{ id: "reply", role: "assistant", content: fence(composition) }])).toEqual([]);
    expect(extractCodeArtifacts([{ id: "reply", role: "assistant", content: fence(composition) + '\n```js\nconsole.log("real code");\n```' }])).toHaveLength(1);
  });
});

describe("dimension-aware image layout", () => {
  it("resolves explicit aspects and measured natural dimensions", () => {
    expect(resolveImageAspect("portrait", { width: 1920, height: 1080 })).toBeCloseTo(0.75, 3);
    expect(resolveImageAspect("video", { width: 600, height: 900 })).toBeCloseTo(16 / 9, 3);
    expect(resolveImageAspect("square")).toBe(1);
    expect(resolveImageAspect("natural", { width: 1600, height: 900 })).toBeCloseTo(16 / 9, 3);
    expect(resolveImageAspect("natural", { width: 600, height: 1000 })).toBeCloseTo(0.6, 3);
    expect(resolveImageAspect("natural")).toBe(1.25);
  });

  it("equalizes heights in a justified row for mixed landscape + portrait pairs", () => {
    const landscapeRatio = 16 / 9;
    const portraitRatio = 9 / 16;
    const weights = computeJustifiedWeights([landscapeRatio, portraitRatio]);
    const totalWeight = weights[0] + weights[1];
    const rowWidth = 670;
    const h0 = (rowWidth * (weights[0] / totalWeight)) / landscapeRatio;
    const h1 = (rowWidth * (weights[1] / totalWeight)) / portraitRatio;
    expect(Math.abs(h0 - h1)).toBeLessThan(0.5);
  });

  it("packs 1 tall portrait and 2 landscapes into balanced Pinterest columns without a black gap", () => {
    const items = [
      { id: "land1", aspectRatio: 1.78, hasCaption: true },
      { id: "land2", aspectRatio: 1.78, hasCaption: true },
      { id: "tall", aspectRatio: 0.56, hasCaption: false },
    ];
    const plan = planImageGroup(items, 2);
    expect(plan.mode).toBe("masonry");
    if (plan.mode === "masonry") {
      expect(plan.columns).toHaveLength(2);
      const colIds = plan.columns.map((c) => c.map((i) => i.id));
      // Tall portrait gets its own column while the two shorter landscapes stack in the other column.
      expect(colIds.some((c) => c.length === 1 && c[0] === "tall")).toBe(true);
      expect(colIds.some((c) => c.length === 2)).toBe(true);
    }
  });

  it("promotes widest image to hero + 2-up justified row for 3 wide landscapes in 2-col grid", () => {
    const items = [
      { id: "w1", aspectRatio: 1.6, hasCaption: false },
      { id: "w2", aspectRatio: 2.0, hasCaption: false },
      { id: "w3", aspectRatio: 1.5, hasCaption: false },
    ];
    const plan = planImageGroup(items, 2);
    expect(plan.mode).toBe("hero-plus-row");
    if (plan.mode === "hero-plus-row") {
      expect(plan.hero.id).toBe("w2");
      expect(plan.row.map((i) => i.id)).toEqual(["w1", "w3"]);
    }
  });

  it("spreads 5+ images into 3 balanced masonry columns on desktop and 2 on compact viewports", () => {
    const items = [
      { id: "1", aspectRatio: 0.7, hasCaption: true },
      { id: "2", aspectRatio: 1.5, hasCaption: false },
      { id: "3", aspectRatio: 1.0, hasCaption: true },
      { id: "4", aspectRatio: 0.65, hasCaption: false },
      { id: "5", aspectRatio: 1.6, hasCaption: true },
      { id: "6", aspectRatio: 0.8, hasCaption: false },
    ];
    const desktop = planImageGroup(items, 2, { isCompact: false, explicitColumns: false });
    expect(desktop.mode).toBe("masonry");
    if (desktop.mode === "masonry") {
      expect(desktop.columns).toHaveLength(3);
      expect(desktop.columns.flat()).toHaveLength(6);
    }

    const mobile = planImageGroup(items, 3, { isCompact: true, explicitColumns: true });
    expect(mobile.mode).toBe("masonry");
    if (mobile.mode === "masonry") {
      expect(mobile.columns).toHaveLength(2);
    }

    const packed = packMasonryColumns(items, 3);
    expect(packed.imbalance).toBeLessThan(0.25);
  });

  it("partitions hero + image runs while preserving mixed text+image grids", () => {
    const heroAndPair = partitionGridRuns(
      [
        { type: "image", image: 0, span: 2 },
        { type: "image", image: 1 },
        { type: "image", image: 2 },
      ],
      2
    );
    expect(heroAndPair.map((r) => r.kind)).toEqual(["normal", "image-run"]);
    expect(heroAndPair[1].items).toHaveLength(2);

    const mixed = partitionGridRuns(
      [
        { type: "image", image: 0 },
        { type: "text", text: "Middle comparison" },
        { type: "image", image: 1 },
      ],
      3
    );
    expect(mixed.map((r) => r.kind)).toEqual(["normal"]);
    expect(mixed[0].items).toHaveLength(3);
  });
});
