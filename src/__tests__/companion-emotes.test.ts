import { describe, expect, it } from "vitest";
import { emoteFromText, isStoryRequest, newThoughtLines, thoughtLine } from "@/lib/companion/bus";

describe("companion emotes from reply text", () => {
  it("makes the face it types", () => {
    expect(emoteFromText("hehe >///< stop it")).toBe("blush");
    expect(emoteFromText("aww <3")).toBe("love");
    expect(emoteFromText("that's so sad T_T")).toBe("sad");
    expect(emoteFromText("hmph! fine.")).toBe("mad");
    expect(emoteFromText("zzz... sweet dreams")).toBe("drowsy");
    expect(emoteFromText("okay ;)")).toBe("wink");
    expect(emoteFromText("hehe, sure!")).toBe("happy");
    expect(emoteFromText("yay!!")).toBe("excited");
  });

  it("ignores plain text, code and links", () => {
    expect(emoteFromText("Here is the answer you asked for.")).toBeNull();
    expect(emoteFromText("Use `x_x` as the name")).toBeNull();
    expect(emoteFromText("See https://example.com/T_T/page")).toBeNull();
  });

  it("spots bedtime story requests", () => {
    expect(isStoryRequest("tell me a audio bed time story")).toBe(true);
    expect(isStoryRequest("read me a fairy tale")).toBe(true);
    expect(isStoryRequest("the history of rome")).toBe(false);
  });
});

describe("thought lines for the room", () => {
  it("turns reasoning into short lines, not keywords", () => {
    expect(thoughtLine("Okay, the user is asking for a calm bedtime story.")).toBe("they want a calm bedtime story");
    expect(thoughtLine("Let me check **the** episode list")).toBe("check the episode list");
    expect(thoughtLine("I need to compare a very long list of sources on whether this anime is worth watching").length).toBeLessThanOrEqual(47);
  });

  it("only hands over finished sentences, once each", () => {
    const text = "First, find the fox. Then make it sleepy. And then";
    const a = newThoughtLines(text, 0);
    expect(a.lines).toEqual(["find the fox", "make it sleepy"]);
    const b = newThoughtLines(text + " it dreams.", a.next);
    expect(b.lines).toEqual(["and then it dreams"]);
  });
});
