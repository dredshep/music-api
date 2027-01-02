import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.API_KEY ??= "test-key-test-key-test-key-test-key";
process.env.DATABASE_PATH ??= join(mkdtempSync(join(tmpdir(), "catalogue-copy-")), "test.sqlite");
process.env.NAVIDROME_USERNAME ??= "x";
process.env.NAVIDROME_PASSWORD ??= "x";

const realFetch = globalThis.fetch;
let calls: string[] = [];
let graph: typeof import("../src/services/music-graph");
let copy: typeof import("../src/services/catalogue-copy");
let round: typeof import("../src/services/catalogue-round");
let clearCache: () => void;
beforeAll(async () => {
  (await import("../src/config")).loadConfig();
  (await import("../src/db/database")).initDatabase();
  graph = await import("../src/services/music-graph");
  copy = await import("../src/services/catalogue-copy");
  round = await import("../src/services/catalogue-round");
  const { deleteCacheByPrefix } = await import("../src/db/repositories/cache");
  clearCache = () => deleteCacheByPrefix("graph:v1:dz-");
  round.gap.ms = 0;
});
beforeEach(() => {
  clearCache();
  Object.assign(graph.deezer, { failures: 0, restUntil: 0 });
  copy.copyDb().exec("DELETE FROM answers; DELETE FROM artists_wanted; DELETE FROM albums_wanted");
});
afterEach(() => { globalThis.fetch = realFetch; Object.assign(graph.deezer, { failures: 0, restUntil: 0 }); });

const album = (id: number, title: string, record_type = "album") => ({ id, title, record_type, nb_tracks: 1, artist: { id: 7, name: "Koto" }, preview: "https://gone.example/x.mp3", tracks: { data: [{ id: id * 10, title: `${title} song`, duration: 100, artist: { id: 7, name: "Koto" } }] } });
const KOTO: Array<[string, unknown]> = [
  ["/search/artist", { data: [{ id: 7, name: "Koto", nb_fan: 9 }] }],
  ["/artist/7/top", { data: [] }], ["/artist/7/related", { data: [{ id: 8, name: "Laserdance" }] }],
  ["/artist/7/albums", { data: [album(1, "Visitors", "single"), album(2, "Masterpieces")] }],
  ["/artist/7", { id: 7, name: "Koto", nb_fan: 9 }], ["/album/1", album(1, "Visitors", "single")], ["/album/2", album(2, "Masterpieces")],
];
function deezer(routes: Array<[string, unknown]> | "closed" | "gone") {
  calls = [];
  globalThis.fetch = (async (input: unknown) => {
    const path = String(input).replace("https://api.deezer.com", "");
    calls.push(path);
    if (routes === "gone") throw new TypeError("connection refused");
    if (routes === "closed") return Response.json({ error: { type: "OAuthException", message: "A token is required", code: 200 } });
    return Response.json(routes.find(([part]) => path.startsWith(part))?.[1] ?? { error: { code: 800, message: "no data" } });
  }) as unknown as typeof fetch;
}

test("a page and an album that were seen once stay when Deezer closes", async () => {
  deezer(KOTO);
  const page = await graph.catalogArtist("7");
  const record = await graph.catalogAlbum("2");
  for (const how of ["closed", "gone"] as const) {
    clearCache();
    deezer(how);
    expect(await graph.catalogArtist("7")).toEqual(page);
    expect(await graph.catalogAlbum("2")).toEqual(record);
    expect(calls.length).toBeGreaterThan(0);
    await expect(graph.catalogAlbum("99")).rejects.toThrow();
  }
  expect(JSON.stringify(copy.keptAnswer("/album/2"))).not.toContain("gone.example");
});

test("an empty answer never takes the place of a good one", async () => {
  deezer(KOTO);
  await graph.catalogArtist("7");
  clearCache();
  deezer([["/artist/7/albums", { data: [] }], ["/artist/7/related", { data: [] }], ["/artist/7", {}]]);
  const page = await graph.catalogArtist("7");
  expect([page.artist.name, page.albums.length, page.related.length]).toEqual(["Koto", 2, 1]);
});

test("after many failures nobody waits for Deezer, and it gets another chance later", async () => {
  deezer(KOTO);
  await graph.catalogAlbum("2");
  deezer("gone");
  for (let id = 100; id < 108; id++) await graph.catalogAlbum(String(id)).catch(() => null);
  clearCache();
  calls = [];
  expect((await graph.catalogAlbum("2"))?.title).toBe("Masterpieces");
  await expect(graph.catalogAlbum("300")).rejects.toThrow("right now");
  expect(calls).toEqual([]);
  graph.deezer.restUntil = 0;
  deezer(KOTO);
  expect((await graph.catalogAlbum("1"))?.title).toBe("Visitors");
});

test("the round: pages first, then albums, singles last, and nothing twice", async () => {
  deezer(KOTO);
  round.wantArtists([{ name: "Koto" }, { name: "KOTO" }, { name: "Nobody Known" }]);
  while (await round.copyStep());
  const albums = calls.filter((path) => path.startsWith("/album/"));
  expect(albums).toEqual(["/album/2", "/album/1"]);
  expect(calls.slice(-2)).toEqual(albums);
  expect(round.copyState()).toMatchObject({ artists: 2, artistsDone: 2, albums: 2, albumsLeft: 0 });
  calls = [];
  round.wantArtists([{ name: "Koto" }, { name: "Nobody Known" }]);
  expect(await round.copyStep()).toBe(false);
  expect(calls).toEqual([]);
  deezer("gone");
  expect((await graph.findCatalogArtist("koto"))?.id).toBe("7");
});

test("the round stops at a refusal and goes on where it was", async () => {
  deezer("closed");
  round.wantArtists([{ name: "Somebody", id: "7" }]);
  await expect(round.copyStep()).rejects.toThrow("token");
  expect(round.copyState().artistsDone).toBe(0);
  deezer(KOTO);
  while (await round.copyStep());
  expect(round.copyState()).toMatchObject({ artistsDone: 1, albums: 2 });
});
