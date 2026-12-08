import { beforeEach, describe, expect, it, vi } from "vitest";

// An in-memory app_kv table and a fake Vercel Sandbox, so the start-up logic runs for real.
const kv = new Map<string, { value: string; at: number }>();
const mocks = vi.hoisted(() => ({ created: [] as string[], healthyAfter: 0, stopped: [] as string[] }));

vi.mock("@/lib/server/db", () => ({
  q: async (sql: string, args: unknown[]) => {
    if (sql.startsWith("DELETE")) { const [k, v] = args as string[]; if (v === undefined || kv.get(k)?.value === v) kv.delete(k); return []; }
    const [k, v] = args as string[];
    const cur = kv.get(k);
    if (sql.includes("WHERE app_kv.updated_at") && cur && Date.now() - cur.at < 150_000) return [];
    kv.set(k, { value: v, at: Date.now() });
    return [{ key: k }];
  },
  q1: async (_sql: string, args: string[]) => (kv.has(args[0]) ? { value: kv.get(args[0])!.value } : null),
}));
vi.mock("@vercel/sandbox", () => ({
  Sandbox: {
    create: async ({ name }: { name: string }) => {
      mocks.created.push(name);
      return { domain: () => `https://${name}.test`, runCommand: async () => {} };
    },
    get: async ({ name }: { name: string }) => ({ stop: async () => { mocks.stopped.push(name); }, readFileToBuffer: async () => Buffer.from("boom: crashed") }),
  },
}));
vi.stubGlobal("fetch", async () => (Date.now() >= mocks.healthyAfter
  ? new Response(JSON.stringify({ inputProtocol: 2 }), { headers: { "content-type": "application/json" } })
  : new Response("no", { status: 502 })));

const { ensureHost, HostStarting, SNAPSHOT_KEY } = await import("@/lib/server/agent-host");

describe("agent computer start-up", () => {
  beforeEach(() => {
    kv.clear(); mocks.created.length = 0; mocks.stopped.length = 0;
    kv.set(SNAPSHOT_KEY, { value: JSON.stringify({ snapshotId: "snap1" }), at: 0 });
    process.env.AGENT_HOST_WAIT_SEC = "20";
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 50 });
  });

  it("survives a request running out of time: the next one waits for the same computer", async () => {
    mocks.healthyAfter = Date.now() + 30_000; // slower than one request's budget
    const first = ensureHost().catch((e) => e);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await first).toBeInstanceOf(HostStarting);
    expect(mocks.created).toHaveLength(1);

    const second = ensureHost();
    await vi.advanceTimersByTimeAsync(10_000);
    const host = await second;
    expect(host.url).toBe(`https://${mocks.created[0]}.test`);
    expect(mocks.created).toHaveLength(1); // never started a second one
    vi.useRealTimers();
  });

  it("gives a reason when the computer never comes up, instead of spinning", async () => {
    mocks.healthyAfter = Number.MAX_SAFE_INTEGER;
    const a = ensureHost().catch((e) => e); await vi.advanceTimersByTimeAsync(25_000); expect(await a).toBeInstanceOf(HostStarting);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const b = ensureHost().catch((e) => e); await vi.advanceTimersByTimeAsync(25_000);
    expect(String(await b)).toMatch(/didn't start[\s\S]*boom: crashed/);
    expect(mocks.stopped).toEqual([mocks.created[0]]);
    vi.useRealTimers();
  });
});
