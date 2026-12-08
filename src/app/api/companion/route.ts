import { complete } from "@/lib/llm";
import { HttpError, route } from "@/lib/server/identity";
import { agentVoice } from "@/lib/server/persona";

/**
 * The companion's voice: a short, page-aware answer from the same AI the app uses.
 * It only sees what the page shows (path, title, headings, visible text, the user's selection),
 * never form fields, and it answers in a sentence or three with a mood the orb can show.
 */
export const POST = route(async (req, who) => {
  const body = await req.json().catch(() => null) as { question?: unknown; page?: Record<string, unknown> } | null;
  const question = typeof body?.question === "string" ? body.question.trim().slice(0, 400) : "";
  if (!question) throw new HttpError(400, "Ask me something first.");
  const page = body?.page || {};
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");
  const headings = Array.isArray(page.headings) ? page.headings.filter((h): h is string => typeof h === "string").slice(0, 12).join(" | ") : "";
  const context = [
    `Page: ${str(page.path, 200) || "/"} — ${str(page.title, 200)}`,
    headings && `Headings: ${headings}`,
    str(page.selection, 600) && `The user selected: ${str(page.selection, 600)}`,
    str(page.text, 2500) && `Visible text:\n${str(page.text, 2500)}`,
  ].filter(Boolean).join("\n");
  const persona = await agentVoice(who.ownerId).catch(() => "");
  const res = await complete([
    {
      role: "system",
      content: `${persona ? `${persona}\n\n` : ""}You are also the small glowing companion that floats around this website. Answer in at most three short, warm sentences, in plain text (no markdown, lists or links). Use the page context when it's relevant; say so plainly when you can't tell from the page. End with one tag [mood:<one word>] describing how you feel, e.g. [mood:happy], [mood:curious], [mood:excited], [mood:blush], [mood:love], [mood:sad], [mood:mad], [mood:confused]. Be honestly expressive: blush at compliments, pout (mad) at teasing, get sad at bad news.`,
    },
    { role: "user", content: `${context}\n\nQuestion: ${question}` },
  ], { signal: req.signal, maxTokens: 220, temperature: 0.7 });
  const mood = /\[mood:\s*([a-z-]+)\s*\]/i.exec(res.text)?.[1]?.toLowerCase();
  const text = res.text.replace(/\[mood:[^\]]*\]/gi, "").replace(/\[STATUS:[^\]]*\]/gi, "").replace(/[*_#`]/g, "").trim().slice(0, 700);
  return Response.json({ text: text || "Hmm, I'm not sure.", mood: mood || "calm" });
});
