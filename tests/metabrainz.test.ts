import { afterEach, beforeEach, expect, test } from "bun:test";
import { askMetaBrainz, names, resetMetaBrainz, restingUntil } from "../src/services/metabrainz";

const realFetch = globalThis.fetch;
const realLookup = names.lookup;
let asked = 0;
let answer: (relay: boolean) => Response = () => new Response("{}");
beforeEach(() => {
  resetMetaBrainz();
  asked = 0;
  delete process.env.METABRAINZ_RELAY_DIR;
  names.lookup = async () => ({});
  globalThis.fetch = (async (_url: string, init: { unix?: string }) => { asked += 1; return answer(Boolean(init.unix)); }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; names.lookup = realLookup; delete process.env.METABRAINZ_RELAY_DIR; resetMetaBrainz(); });
const shut = () => { throw new Error("unknown certificate verification error"); };
const minutes = () => (restingUntil()! - Date.now()) / 60_000;
const ask = () => askMetaBrainz("https://musicbrainz.org/ws/2/artist").then(() => "ok", (error) => error.code ?? "failed");

test("leaves them alone after three refusals", async () => {
  answer = shut;
  expect([await ask(), await ask(), await ask(), await ask(), await ask()]).toEqual(["failed", "failed", "failed", "METABRAINZ_RESTING", "METABRAINZ_RESTING"]);
  expect(asked).toBe(3);
  expect(minutes()).toBeCloseTo(5, 0);
});

test("one answer clears the count, and being slow is no refusal", async () => {
  answer = shut;
  await ask(); await ask();
  answer = () => new Response("{}");
  expect(await ask()).toBe("ok");
  answer = () => { throw new DOMException("The operation timed out.", "TimeoutError"); };
  for (let i = 0; i < 5; i++) await ask();
  expect(restingUntil()).toBeNull();
});

test("ListenBrainz is asked with a pause in between", async () => {
  answer = () => new Response("{}");
  const started = Date.now();
  await Promise.all([1, 2, 3].map(() => askMetaBrainz("https://api.listenbrainz.org/1/x")));
  expect(Date.now() - started).toBeGreaterThanOrEqual(650);
});

test("many failures at the same moment make one short rest, not a long one", async () => {
  answer = shut;
  await Promise.all(Array.from({ length: 12 }, ask));
  expect(minutes()).toBeCloseTo(5, 0);
});

test("trouble with names on this side is no refusal", async () => {
  answer = shut;
  names.lookup = async () => { throw new Error("ENOTFOUND"); };
  for (let i = 0; i < 5; i++) await ask();
  expect(restingUntil()).toBeNull();
});

test("a cut connection goes the other way at once, and stays there until that fails", async () => {
  process.env.METABRAINZ_RELAY_DIR = "/run/relay";
  const ways: boolean[] = [];
  answer = (relay) => { ways.push(relay); return relay ? new Response("{}") : shut(); };
  expect([await ask(), await ask()]).toEqual(["ok", "ok"]);
  expect(ways).toEqual([false, true, true]);
  answer = (relay) => { ways.push(relay); return relay ? shut() : new Response("{}"); };
  expect([await ask(), await ask()]).toEqual(["ok", "ok"]);
  expect(ways.slice(3)).toEqual([true, false, false]);
});

test("rests when both ways are shut", async () => {
  process.env.METABRAINZ_RELAY_DIR = "/run/relay";
  answer = shut;
  expect([await ask(), await ask(), await ask(), await ask()]).toEqual(["failed", "failed", "failed", "METABRAINZ_RESTING"]);
  expect(asked).toBe(6);
});

test("the next question goes the other way after silence", async () => {
  process.env.METABRAINZ_RELAY_DIR = "/run/relay";
  answer = (relay) => { if (relay) return new Response("{}"); throw new DOMException("The operation timed out.", "TimeoutError"); };
  expect([await ask() === "ok", await ask() === "ok"]).toEqual([false, true]);
});
