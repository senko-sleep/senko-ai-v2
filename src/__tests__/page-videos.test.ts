import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { chromium, type Browser } from "playwright";
import { findPageVideos } from "@/lib/agent/page-videos";

// Real Chromium against a local site: a page with its own player, one whose player lives in an
// iframe, and one that embeds YouTube.
let server: Server, base = "", browser: Browser;
const pages: Record<string, string> = {
  "/direct": `<title>Cats</title><video src="/media/cat.mp4" poster="/p.jpg" width="640" height="360" controls></video>`,
  "/framed": `<title>Framed</title><iframe src="/player" width="640" height="360"></iframe>`,
  "/player": `<video width="600" height="340"><source src="/media/clip.webm"></video>`,
  "/yt": `<title>Embed</title><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="560" height="315"></iframe>`,
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const html = pages[req.url || ""];
    if (html) { res.setHeader("content-type", "text/html"); res.end(`<!doctype html><body>${html}</body>`); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch();
});
afterAll(async () => { await browser?.close(); server?.close(); });

describe("finding videos to send into the chat (real Chromium)", () => {
  it("takes the page's own player", async () => {
    const p = await browser.newPage();
    await p.route(/youtube/, (r) => r.fulfill({ body: "" }));
    await p.goto(`${base}/direct`);
    const [v] = await findPageVideos(p);
    expect(v).toMatchObject({ src: `${base}/media/cat.mp4`, kind: "file", poster: `${base}/p.jpg` });
  });

  it("finds a player that lives inside an iframe", async () => {
    const p = await browser.newPage();
    await p.goto(`${base}/framed`);
    await p.waitForTimeout(200);
    const found = await findPageVideos(p);
    expect(found.map((v) => v.src)).toContain(`${base}/media/clip.webm`);
  });

  it("turns a YouTube embed into a privacy-friendly player", async () => {
    const p = await browser.newPage();
    await p.route(/youtube/, (r) => r.fulfill({ body: "<html></html>", contentType: "text/html" }));
    await p.goto(`${base}/yt`);
    const [v] = await findPageVideos(p);
    expect(v).toMatchObject({ src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", kind: "embed" });
  });
});
