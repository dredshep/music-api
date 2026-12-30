import { afterEach, expect, test } from "bun:test";
import { collectSearchResults, findOrStartSearch } from "../src/services/slskd";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("a search that is still running is waited for, and the one in line behind it is stopped", async () => {
  const started = Date.now();
  const stopped: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const id = path.match(/searches\/([^/]+)/)![1]!;
    if (init?.method === "PUT") { stopped.push(id); return new Response(null, { status: 200 }); }
    const done = id === "first" && Date.now() - started > 2500;
    if (path.endsWith("/responses")) {
      return Response.json(done ? [{ username: "someone", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1, fileCount: 1, lockedFileCount: 0, files: [{ filename: "Draconian\\Sovran\\01 Heavy Lies the Crown.mp3", size: 1, length: 1 }], lockedFiles: [] }] : []);
    }
    return Response.json({ id, searchText: id, state: done ? "Completed, TimedOut" : id === "first" ? "InProgress" : "Queued", isComplete: done, fileCount: 2966, responseCount: 227 });
  }) as typeof fetch;
  const { responses } = await collectSearchResults(["first", "second"], { minMs: 100, maxMs: 1000, enough: () => false });
  expect(responses).toHaveLength(1);
  await Bun.sleep(20);
  expect(stopped).toEqual(["second"]);
}, 10_000);

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const stand = (stored: object[]) => {
  const asked: string[] = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method !== "POST") { await Bun.sleep(5); return Response.json(stored); }
    const { searchText } = JSON.parse(String(init.body)) as { searchText: string };
    asked.push(searchText);
    return Response.json({ id: `new${asked.length}`, searchText, state: "Requested", startedAt: new Date().toISOString(), fileCount: 0, responseCount: 0 });
  }) as typeof fetch;
  return asked;
};

test("the same words are searched for once, also by two requests at the same moment", async () => {
  const asked = stand([]);
  const [a, b] = await Promise.all([findOrStartSearch("Draconian Sovran"), findOrStartSearch("draconian - sovran")]);
  expect(asked).toEqual(["Draconian Sovran"]);
  expect([a.search.id, a.reused, b.search.id, b.reused]).toEqual(["new1", false, "new1", true]);
});

test("a recent search is used again; an old, failed or stopped one is not", async () => {
  const search = (id: string, minutes: number, state = "Completed, TimedOut", fileCount = 9) => ({ id, searchText: "Draconian Sovran", state, fileCount, responseCount: 1, startedAt: minutesAgo(minutes) });
  let asked = stand([search("older", 30), search("newer", 10), search("ancient", 60 * 24 * 130)]);
  expect((await findOrStartSearch("Draconian Sovran")).search.id).toBe("newer");
  expect(asked).toEqual([]);
  asked = stand([search("ancient", 60), search("broken", 2, "Completed, Errored"), search("stopped", 2, "Completed, Cancelled", 0)]);
  expect((await findOrStartSearch("Draconian Sovran")).reused).toBe(false);
  expect(asked).toHaveLength(1);
});
