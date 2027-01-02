import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.API_KEY ??= "test-key-test-key-test-key-test-key";
process.env.DATABASE_PATH ??= join(mkdtempSync(join(tmpdir(), "tidal-")), "test.sqlite");
process.env.NAVIDROME_USERNAME ??= "x";
process.env.NAVIDROME_PASSWORD ??= "x";

const realFetch = globalThis.fetch;
let calls: string[] = [];
let tidal: typeof import("../src/services/tidal");
let config: import("../src/config").Config;
beforeAll(async () => {
  config = (await import("../src/config")).loadConfig();
  (await import("../src/db/database")).initDatabase();
  tidal = await import("../src/services/tidal");
});
beforeEach(() => { tidal.forget(); Object.assign(tidal.pace, { gapMs: 0, secondMs: 1 }); calls = []; Object.assign(config, { TIDAL_CLIENT_ID: "id", TIDAL_CLIENT_SECRET: "secret" }); });
afterEach(() => { globalThis.fetch = realFetch; Object.assign(config, { TIDAL_CLIENT_ID: "", TIDAL_CLIENT_SECRET: "" }); });

const artist = (id: string, name: string) => ({ id, type: "artists", attributes: { name } });
const near = (id: string, name: string, ...titles: string[]) => ({ ...artist(id, name), relationships: { albums: { data: titles.map((title) => ({ id: title })) } } });
const album = (title: string) => ({ id: title, type: "albums", attributes: { title } });
function answer(routes: Array<[string, unknown | (() => Response)]>) {
  globalThis.fetch = (async (input: unknown) => {
    const url = decodeURIComponent(String(input));
    calls.push(url);
    if (url.includes("oauth2/token")) return Response.json({ access_token: "t", expires_in: 14400 });
    const hit = routes.find(([part]) => url.includes(part))?.[1];
    return typeof hit === "function" ? (hit as () => Response)() : hit ? Response.json(hit) : new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

test("the neighbours of the one who made these records, in TIDAL's order, and asked for once", async () => {
  answer([
    ["/searchResults", { included: [artist("1", "Okkoto Band"), artist("2", "OKKOTO"), artist("3", "Okkoto")] }],
    ["/artists/2/relationships/albums", { included: [album("Somebody Else")] }],
    ["/artists/3/relationships/albums", { included: [album("Problems (Deluxe Edition)"), album("End")] }],
    ["/artists/3/relationships/similarArtists", { data: [{ id: "9" }, { id: "8" }, { id: "7" }, { id: "6" }, { id: "3" }], included: [near("8", "Dahryl", "Dark"), near("9", "753", "Night (Remix)"), near("7", "Fresh", "Raise Hell", "Morgan & Joanne", "Guest"), near("6", "Gone", "Away"), artist("3", "Okkoto"), ...["Dark", "Night (Remix)", "Raise Hell", "Morgan & Joanne", "Guest", "Away"].map(album)] }],
    // The catalogue knows another Fresh, and nobody called Gone.
    ["q=Dahryl", { data: [{ id: 80, name: "Dahryl", nb_fan: 1 }] }], ["q=753", { data: [{ id: 90, name: "753", nb_fan: 1 }] }], ["q=Fresh", { data: [{ id: 70, name: "Fresh", nb_fan: 9 }] }], ["q=Gone", { data: [] }],
    ["/artist/80/albums", { data: [{ id: 1, title: "Dark" }] }], ["/artist/90/albums", { data: [{ id: 2, title: "Night" }, { id: 3, title: "Day" }] }], ["/artist/70/albums", { data: [{ id: 4, title: "Guest" }, { id: 5, title: "P.M.R." }] }],
  ]);
  expect(await tidal.similarTo("Okkoto", ["Problems", "Trip"])).toEqual(["753", "Dahryl"]);
  const before = calls.length;
  expect(await tidal.similarTo("OKKOTO", ["Problems"])).toEqual(["753", "Dahryl"]);
  expect(calls).toHaveLength(before);
  expect(calls.some((url) => url.includes("/artists/1/"))).toBe(false);
});

test("a page with several artists of one name belongs to none of the small ones", () => {
  const page = { id: "1", albums: ["Shut Up", "Viva La Fiesta", "Greenlines", "Eventide", "Musique Exotique"] };
  expect(tidal.theOne([page], ["Musique Exotique #01", "Musique Exotique", "Is This A Life?"])).toBeNull();
  expect(tidal.theOne([page], ["Shut Up", "Greenlines", "Eventide"])?.id).toBe("1");
  expect(tidal.theOne([{ id: "2", albums: [] }], ["Anything"])).toBeNull();
});

test("too many questions: an error, and then a rest", async () => {
  answer([["/searchResults", () => new Response("{}", { status: 429, headers: { "retry-after": "20" } })]]);
  await expect(tidal.similarTo("Busy One", ["A"])).rejects.toThrow("429");
  const before = calls.length;
  await expect(tidal.similarTo("Busy Two", ["A"])).rejects.toThrow("rest");
  expect(calls).toHaveLength(before);
});

test("a short rest is waited for", async () => {
  let refusals = 0;
  answer([["/searchResults", () => (refusals++ < 2 ? new Response("{}", { status: 429, headers: { "retry-after": "2" } }) : Response.json({ included: [] }))]]);
  expect(await tidal.similarTo("Patient One", ["A"])).toEqual([]);
  expect(refusals).toBe(3);
});

test("a login that ran out is renewed once", async () => {
  let first = true;
  answer([["/searchResults", () => { if (first) { first = false; return new Response("{}", { status: 401 }); } return Response.json({ included: [] }); }]]);
  expect(await tidal.similarTo("Nobody Here", ["A"])).toEqual([]);
  expect(calls.filter((url) => url.includes("oauth2/token"))).toHaveLength(2);
});

test("without keys nobody is asked", async () => {
  Object.assign(config, { TIDAL_CLIENT_ID: "" });
  answer([]);
  expect(await tidal.similarTo("Somebody", ["A"])).toEqual([]);
  expect(calls).toHaveLength(0);
});
