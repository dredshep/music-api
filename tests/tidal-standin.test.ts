import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.API_KEY ??= "test-key-test-key-test-key-test-key";
process.env.DATABASE_PATH ??= join(mkdtempSync(join(tmpdir(), "standin-")), "test.sqlite");
process.env.NAVIDROME_USERNAME ??= "x";
process.env.NAVIDROME_PASSWORD ??= "x";

const realFetch = globalThis.fetch;
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
let calls: string[] = [];
let graph: typeof import("../src/services/music-graph");
let copy: typeof import("../src/services/catalogue-copy");
let standin: typeof import("../src/services/tidal-standin");
let asking: typeof import("../src/services/tidal-ask");
let config: import("../src/config").Config;
let cache: typeof import("../src/db/repositories/cache");
beforeAll(async () => {
  config = (await import("../src/config")).loadConfig();
  (await import("../src/db/database")).initDatabase();
  graph = await import("../src/services/music-graph");
  copy = await import("../src/services/catalogue-copy");
  standin = await import("../src/services/tidal-standin");
  asking = await import("../src/services/tidal-ask");
  cache = await import("../src/db/repositories/cache");
});
beforeEach(() => {
  cache.deleteCacheByPrefix("graph:v1:");
  copy.copyDb().exec("DELETE FROM answers; DELETE FROM names");
  standin.forgetSearches();
  asking.forget();
  asking.pace.gapMs = 0;
  Object.assign(config, { TIDAL_CLIENT_ID: "id", TIDAL_CLIENT_SECRET: "secret" });
  down();
});
afterEach(() => { globalThis.fetch = realFetch; Object.assign(config, { TIDAL_CLIENT_ID: "", TIDAL_CLIENT_SECRET: "" }); Object.assign(graph.deezer, { failures: 0, restUntil: 0 }); });
const down = () => Object.assign(graph.deezer, { failures: 8, restUntil: Date.now() + 60_000 });

const ref = (type: string, ...ids: string[]) => ({ data: ids.map((id) => ({ type, id })) });
const ART = { id: "art", type: "artworks", attributes: { files: [{ href: "https://resources.tidal.com/images/a/1280x1280.jpg", meta: { width: 1280 } }, { href: "https://resources.tidal.com/images/a/320x320.jpg", meta: { width: 320 } }] } };
const artist = (id: string, name: string, numberOfFollowers = 100) => ({ id, type: "artists", attributes: { name, numberOfFollowers }, relationships: { profileArt: ref("artworks", "art") } });
const album = (id: string, title: string, releaseDate: string, by = "5") => ({ id, type: "albums", attributes: { title, albumType: "EP", releaseDate, numberOfTrackItems: 1, copyright: { text: "℗ 2020 Paper Records" } }, relationships: { artists: ref("artists", by), coverArt: ref("artworks", "art") } });
const track = (id: string, title: string, on: string, version: string | null = null, by = "5") => ({ id, type: "tracks", attributes: { title, version, isrc: "ES1", duration: "PT1H2M3S", explicit: true }, relationships: { artists: ref("artists", by), albums: ref("albums", on) } });
const KOTO = artist("5", "Koto");
const found = (included: Array<{ id: string; type: string }>) => ({
  data: [{ id: "q", type: "searchResults", relationships: Object.fromEntries(["artists", "albums", "tracks"].map((type) => [type, ref(type, ...included.filter((row) => row.type === type).map((row) => row.id))])) }], included,
});
function tidal(routes: Array<[string, unknown]>) {
  calls = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("oauth2/token")) return Response.json({ access_token: "t", expires_in: 14400 });
    if (url.includes("deezer.com")) throw new TypeError("connection refused");
    const hit = routes.find(([part]) => decodeURIComponent(url).replace("https://openapi.tidal.com/v2", "").startsWith(part));
    return hit ? Response.json(hit[1]) : new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}
const HEAD: Record<string, string> = { albums: "artists", items: "albums" };
/** One thing with a list of others in it, as `/artists/5` and `/albums/21` answer. */
const whole = (row: { id: string; type: string; relationships?: object }, name: "albums" | "items", rows: Array<{ id: string; type: string }>, next?: string) => ({
  data: { ...row, relationships: { ...row.relationships, [name]: { data: rows.filter((one) => one.type !== HEAD[name] && one.type !== "artists" && one.type !== "artworks").map(({ id, type }) => ({ id, type })), links: next ? { next } : {} } } }, included: rows,
});
const list = (rows: Array<{ id: string; type: string }>, next?: string) => ({ data: rows.filter((row) => row.type !== "artists" && row.type !== "artworks").map(({ id, type }) => ({ id, type })), included: rows, links: next ? { next } : {} });

test("a search brings songs, albums and artists with one question, and their numbers lead back to TIDAL", async () => {
  tidal([
    ["/searchResults", found([track("31", "Visitors", "21", "Alien Mix"), album("21", "Visitors", "1985-01-01"), KOTO, ART])],
    ["/albums/21/relationships/items?countryCode=ES&include=items,items.artists&page[cursor]=two", { ...list([track("32", "Japanese War Game", "21"), KOTO]) }],
    ["/albums/21", whole(album("21", "Visitors", "1985-01-01"), "items", [track("31", "Visitors", "21", "Alien Mix"), KOTO, ART], "/albums/21/relationships/items?page%5Bcursor%5D=two")],
  ]);
  const { tracks, albums, artists } = await graph.searchCatalog("koto visitors");
  expect(calls.filter((url) => url.includes("searchResults"))).toHaveLength(1);
  expect(tracks[0]).toEqual({ id: "9000000000031", title: "Visitors (Alien Mix)", artist: "Koto", artistId: "9000000000005", album: "Visitors", albumId: "9000000000021", durationMs: 3_723_000, coverUrl: "https://resources.tidal.com/images/a/320x320.jpg", explicit: true, isrc: "ES1" });
  expect(albums[0]).toMatchObject({ title: "Visitors", artist: "Koto", type: "ep", date: "1985-01-01" });
  expect(artists[0]).toMatchObject({ name: "Koto", imageUrl: "https://resources.tidal.com/images/a/320x320.jpg" });
  // Deezer is back, and the number still works.
  Object.assign(graph.deezer, { failures: 0, restUntil: 0 });
  const record = await graph.catalogAlbum(albums[0]!.id);
  expect(record).toMatchObject({ title: "Visitors", label: "Paper Records", trackCount: 2 });
  expect(record!.tracks.map((song) => song.title)).toEqual(["Visitors (Alien Mix)", "Japanese War Game"]);
});

test("one of Deezer's numbers that was only seen in a list is found by its name", async () => {
  // The albums can come in before the page itself.
  copy.keep("/artist/7/albums?limit=100", { data: [{ id: 70, title: "Masterpieces", type: "album" }] });
  copy.keep("/artist/8/related?limit=18", { data: [{ id: 7, name: "Koto", type: "artist" }] });
  tidal([
    ["/searchResults", found([artist("6", "Koto", 2), KOTO, artist("4", "Kotoko", 9000), album("22", "Masterpieces (Live)", "1990-01-01"), album("21", "Masterpieces", "1989-01-01"), ART])],
    ["/artists/5/relationships/tracks", list([track("31", "Visitors", "21"), track("33", "Visitors", "22"), KOTO])],
    ["/artists/5", whole(KOTO, "albums", [album("21", "Masterpieces", "1989-01-01"), ART])],
    ["/albums/21", whole(album("21", "Masterpieces", "1989-01-01"), "items", [track("31", "Visitors", "21"), KOTO])],
  ]);
  const page = await graph.catalogArtist("7");
  expect([page.artist.id, page.albums.map((row) => row.title), page.top.map((song) => song.title)]).toEqual(["9000000000005", ["Masterpieces"], ["Visitors"]]);
  expect(calls.filter((url) => url.includes("/v2/artists/5"))).toHaveLength(2);
  expect((await graph.catalogAlbum("70"))?.id).toBe("9000000000021");
  await expect(graph.catalogArtist("12345")).rejects.toThrow("right now");
});

test("a kept page gets what came out since, if it is surely the same artist", async () => {
  const keepPage = () => {
    copy.keep("/artist/7", { id: 7, name: "Koto", type: "artist" });
    copy.keep("/artist/7/albums?limit=100", { data: [{ id: 70, title: "Masterpieces", type: "album", release_date: "1989-01-01" }] });
    copy.copyDb().query("UPDATE answers SET saved_at=?").run(Date.now() - 10 * DAY);
  };
  keepPage();
  const records = [album("23", "Brand New", daysAgo(3)), album("21", "Masterpieces", "1989-01-01")];
  tidal([["/searchResults", found([KOTO])], ["/artists/5", whole(KOTO, "albums", records)]]);
  expect((await graph.catalogArtist("7")).albums.map((row) => [row.title, row.id])).toEqual([["Brand New", "9000000000023"], ["Masterpieces", "70"]]);
  // Somebody else of that name, with other records.
  cache.deleteCacheByPrefix("graph:v1:");
  standin.forgetSearches();
  tidal([["/searchResults", found([KOTO])], ["/artists/5", whole(KOTO, "albums", [records[0]!, album("24", "Folk Songs", "2001-01-01"), album("25", "More Folk", "2003-01-01")])]]);
  expect((await graph.catalogArtist("7")).albums.map((row) => row.title)).toEqual(["Masterpieces"]);
});

test("TIDAL is not asked while Deezer only stumbles, and its answers are not remembered for long", async () => {
  tidal([["/searchResults", found([KOTO])]]);
  Object.assign(graph.deezer, { failures: 0, restUntil: 0 });
  await expect(graph.findCatalogArtist("Koto")).rejects.toThrow("refused");
  expect(calls.some((url) => url.includes("tidal.com"))).toBe(false);
  down();
  expect((await graph.findCatalogArtist("Koto"))?.id).toBe("9000000000005");
  const { expires_at } = (await import("../src/db/database")).getDb().query("SELECT expires_at FROM cache WHERE key='graph:v1:dz-find-artist:koto'").get() as { expires_at: string };
  expect(Date.parse(expires_at) - Date.now()).toBeLessThan(3.1 * DAY);
});

test("when it is time to try again, one question finds out and the rest does not wait", async () => {
  tidal([["/searchResults", found([KOTO])]]);
  graph.deezer.restUntil = 0;
  await Promise.all(["a", "b", "c", "d"].map((name) => graph.findCatalogArtist(`Koto ${name}`)));
  expect(calls.filter((url) => url.includes("deezer.com"))).toHaveLength(1);
});

test("a page goes before a long list of songs", async () => {
  tidal([["/searchResults", found([])], ["/artists/5", { data: KOTO }]]);
  const many = asking.unhurried(() => Promise.all(["a", "b", "c", "d"].map((name) => graph.findCatalogTrack("Koto", name))));
  await Bun.sleep(0);
  const page = graph.catalogArtist("9000000000005");
  await Promise.all([many, page]);
  const order = calls.filter((url) => url.includes("openapi")).map((url) => (url.includes("searchResults") ? "song" : "page"));
  expect(order.lastIndexOf("page")).toBeLessThan(order.lastIndexOf("song") - 1);
});

test("fans: small stays small", () => {
  expect(standin.fansFrom(0)).toBe(0);
  expect(standin.fansFrom(220)).toBeLessThan(500);
  expect(standin.fansFrom(900_000)).toBeGreaterThan(5_000_000);
});
