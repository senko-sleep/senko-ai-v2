import { describe, expect, it } from "vitest";
import { cleanImageSubject, detectImageIntentQuery, parseImageGroups } from "@/lib/server/images";

describe("image requests with several sets", () => {
  it("splits 'N of A, then N of B' into separate searches with their own counts", () => {
    const m = "images of only anya forger please make 5 of them in some grid  then make 5 of them for becky black bell";
    expect(parseImageGroups(m)).toEqual([
      { label: "Anya Forger", query: "anya forger solo", count: 5 },
      { label: "Becky Black Bell", query: "becky black bell", count: 5 },
    ]);
  });
  it("reads a count in front of each set and shares a single count", () => {
    expect(parseImageGroups("show me 5 pics of goku and 3 of vegeta")?.map((g) => [g.label, g.count])).toEqual([["Goku", 5], ["Vegeta", 3]]);
    expect(parseImageGroups("send me 4 pictures of naruto then sasuke")?.map((g) => [g.label, g.count])).toEqual([["Naruto", 4], ["Sasuke", 4]]);
  });
  it("keeps single subjects and follow-up instructions together", () => {
    expect(parseImageGroups("send me pics of tom and jerry")).toBeUndefined();
    expect(parseImageGroups("images of anya forger")).toBeUndefined();
    expect(parseImageGroups("show me images of cats then explain why they purr")).toBeUndefined();
  });
  it("drops layout and politeness words from the search query", () => {
    expect(cleanImageSubject("only anya forger please make 5 of them in some grid")).toEqual({ subject: "anya forger", solo: true });
    expect(detectImageIntentQuery("show me pictures of cats in a grid please")).toBe("cats");
  });
});
