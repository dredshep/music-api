import { afterEach, beforeEach, expect, test } from "bun:test";
import { askMetaBrainz, resetMetaBrainz, restingUntil } from "../src/services/metabrainz";

const realFetch = globalThis.fetch;
let asked = 0;
let answer: () => Response = () => new Response("{}");
beforeEach(() => {
  resetMetaBrainz();
  asked = 0;
  globalThis.fetch = (async () => { asked += 1; return answer(); }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; resetMetaBrainz(); });
const shut = () => { throw new Error("unknown certificate verification error"); };
const ask = () => askMetaBrainz("https://musicbrainz.org/ws/2/artist").then(() => "ok", (error) => error.code ?? "failed");

test("leaves them alone after three refusals", async () => {
  answer = shut;
  expect([await ask(), await ask(), await ask(), await ask(), await ask()]).toEqual(["failed", "failed", "failed", "METABRAINZ_RESTING", "METABRAINZ_RESTING"]);
  expect(asked).toBe(3);
  expect(restingUntil()! - Date.now()).toBeGreaterThan(55 * 60_000);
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
