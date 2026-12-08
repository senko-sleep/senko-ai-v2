import { describe, expect, it } from "vitest";
import { emoteFromText, isStoryRequest } from "@/lib/companion/bus";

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
