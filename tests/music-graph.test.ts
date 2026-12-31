import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.API_KEY ??= "test-key-test-key-test-key-test-key";
process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), "music-graph-")), "test.sqlite");
process.env.NAVIDROME_URL ??= "http://navidrome.invalid";
process.env.NAVIDROME_USERNAME ??= "x";
process.env.NAVIDROME_PASSWORD ??= "x";
process.env.SLSKD_URL ??= "http://slskd.invalid";
process.env.SLSKD_API_KEY ??= "x";
process.env.LISTENBRAINZ_TOKEN = "secret-token";

const realFetch = globalThis.fetch;
type Call = { url: string; auth: string | null };
let calls: Call[] = [];
function answer(routes: Array<[string, unknown]>) {
  calls = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
    const hit = routes.find(([part]) => url.includes(part));
    return hit ? Response.json(hit[1]) : new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

let graph: typeof import("../src/services/music-graph");
beforeAll(async () => {
  (await import("../src/config")).loadConfig();
  (await import("../src/db/database")).initDatabase();
  graph = await import("../src/services/music-graph");
});
afterEach(() => { globalThis.fetch = realFetch; });

const A = "8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11";

describe("finding a release in the catalogue", () => {
  test("asks in plain words when the exact search knows nothing, and prefers the album itself", async () => {
    const row = (id: number, title: string, record_type = "album", name = "Björk") => ({ id, title, record_type, artist: { id: 1, name } });
    answer([
      ["album%3A%22", { data: [] }],
      ["/search/album", { data: [row(1, "Vespertine (Live)"), row(2, "Vespertine", "single"), row(3, "Vespertine"), row(4, "Vespertine", "album", "Somebody Else")] }],
      ["/album/3", { ...row(3, "Vespertine"), tracks: { data: [] } }],
    ]);
    expect((await graph.findCatalogAlbum("Björk", "Vespertine"))?.id).toBe("3");
    expect(calls).toHaveLength(3);
  });

  test("remembers that there is nothing", async () => {
    answer([["/search", { data: [] }]]);
    expect(await graph.findCatalogTrack("Nobody", "Nothing")).toBeNull();
    expect(await graph.findCatalogTrack("Nobody", "Nothing")).toBeNull();
    expect(calls).toHaveLength(2);
  });
});

describe("songs for a style", () => {
  /** Songs by tag, as ListenBrainz gives them: `tags` joined with "+" when all of them are asked for. */
  const tagged = (songs: Record<string, string[]>, broken: string[] = []) => {
    const asked: string[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/lb-radio/tags")) {
        const key = url.searchParams.getAll("tag").join("+");
        asked.push(`${url.searchParams.get("operator")} ${key}`);
        if (broken.includes(key)) return new Response("no", { status: 400 });
        return Response.json((songs[key] ?? []).map((recording_mbid) => ({ recording_mbid, percent: 100 })));
      }
      const { recording_mbids } = JSON.parse(String(init?.body)) as { recording_mbids: string[] };
      return Response.json(Object.fromEntries(recording_mbids.map((id) => [id, { artist: { name: "Somebody" }, recording: { name: `Song ${id}` } }])));
    }) as unknown as typeof fetch;
    return asked;
  };
  const many = (name: string, count: number) => Array.from({ length: count }, (_, at) => `${name}${at}`);

  test("a style with enough songs is asked for once, word by word", async () => {
    const asked = tagged({ "test shoegaze": many("shoe", 80) });
    expect(await graph.getTagTopTracks("Test Shoegaze", 80)).toHaveLength(80);
    expect(asked).toEqual(["OR test shoegaze"]);
  });

  test("a style nobody tags that way is found in other words, closest first", async () => {
    const asked = tagged({ "occitan folk music": ["m1", "both"], "occitan+folk": ["both", "p1"] });
    const rows = await graph.getTagTopTracks("occitan folk", 80);
    expect(rows.map((row) => [row.mbid, row.rank])).toEqual([["m1", 1], ["both", 2], ["p1", 3]]);
    expect(asked.sort()).toEqual(["AND occitan+folk", "OR occitan folk", "OR occitan folk music"]);
  });

  test("one failed question does not lose the songs of the others, but no answer at all is an error", async () => {
    tagged({ "breton+punk": ["b1"] }, ["breton punk music"]);
    expect(await graph.getTagTopTracks("breton punk", 80)).toHaveLength(1);
    tagged({}, ["corsican punk music", "corsican+punk"]);
    expect(graph.getTagTopTracks("corsican punk", 80)).rejects.toThrow("ListenBrainz returned 400");
  });

  test("other words for a style", () => {
    expect(graph.otherTags("Romanian  doom metal")).toEqual([["romanian doom metal music"], ["romanian", "doom metal"], ["romanian doom", "metal"]]);
    expect(graph.otherTags("occitan folk music")).toEqual([["occitan folk"], ["occitan", "folk"]]);
    expect(graph.otherTags("folk")).toEqual([["folk music"]]);
  });
});

describe("music graph", () => {
  test("similar artists are ordered, scaled, and exclude the artist", async () => {
    answer([["similar-artists", [
      { artist_mbid: "b", name: "Second", score: 50 },
      { artist_mbid: "c", name: "First", score: 100 },
      { artist_mbid: A, name: "Portishead", score: 900 },
    ]]]);
    const rows = await graph.similarArtistsByMbid(A);
    expect(rows.map((r) => [r.name, r.match])).toEqual([["First", 1], ["Second", 0.5]]);
    // The token belongs to ListenBrainz's own address only.
    expect(calls[0]!.auth).toBeNull();
    await graph.similarArtistsByMbid(A);
    expect(calls).toHaveLength(1);
  });

  test("best-known songs list each song once and leave out live and remixes", async () => {
    const row = (name: string, listens: number) => ({ recording_mbid: name, recording_name: name, artist_name: "Portishead", total_listen_count: listens, length: 305000 });
    answer([["top-recordings-for-artist", [row("Roads", 100), row("Roads (live)", 90), row("Glory Box", 80), row("Glory Box (Olde English mix)", 70), row("Roads", 60)]]]);
    const rows = await graph.topTracksByMbid(A);
    expect(rows.map((r) => r.name)).toEqual(["Roads", "Glory Box"]);
    expect(calls[0]!.auth).toBe("Token secret-token");
  });

  test("names are looked up without version notes and remembered", async () => {
    let sent: unknown;
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return Response.json([{ index: 0, recording_mbid: "r1", artist_mbids: ["a1"], recording_name: "Heroes", artist_credit_name: "David Bowie" }]);
    }) as unknown as typeof fetch;
    const [found, missing] = await graph.resolveRecordings([{ artist: "David Bowie", title: "Heroes - 2017 Remaster" }, { artist: "Nobody", title: "Nothing" }]);
    expect(sent).toEqual({ recordings: [{ artist_name: "David Bowie", recording_name: "Heroes" }, { artist_name: "Nobody", recording_name: "Nothing" }] });
    expect(found?.recordingMbid).toBe("r1");
    expect(missing).toBeNull();
  });
});

describe("catalogue filter words", () => {
  test("both the current and the older words are accepted", async () => {
    const { catalogIndexRoutes } = await import("../src/routes/catalog-index");
    answer([]);
    for (const word of ["not_found", "missing"]) {
      const res = await catalogIndexRoutes.request("/catalog/index", { method: "POST", body: JSON.stringify({ classifications: [word] }), headers: { "content-type": "application/json" } });
      expect(res.status).not.toBe(400);
    }
  });
});

describe("music by many artists", () => {
  const release = (id: string, group: string, title: string, artist: string, types: string[], front = false) => ({ id, title, date: "1990", "artist-credit": [{ name: artist }], "cover-art-archive": { front }, "release-group": { id: group, "secondary-types": types, "first-release-date": "1989-05" } });

  test("an artist's compilations: one edition of each, no guest parts, pictures and the most played first", async () => {
    answer([
      ["track_artist=", { releases: [
        release("r1", "g1", "Italo Disco Hits", "Various Artists", ["Compilation"]),
        release("r2", "g1", "Italo Disco Hits", "Various Artists", ["Compilation"], true),
        release("r3", "g2", "Best of a Friend", "A Friend", ["Compilation"], true),
        release("r4", "g3", "In the Mix", "DJ Somebody", ["DJ-mix"], true),
        release("r5", "g4", "No Picture", "Various Artists", ["Compilation"]),
      ] }],
      ["popularity/release-group", [{ release_group_mbid: "g1", total_listen_count: 5 }, { release_group_mbid: "g3", total_listen_count: 90 }, { release_group_mbid: "g4", total_listen_count: 999 }]],
    ]);
    const rows = await graph.artistAppearances("8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f12");
    expect(rows.map((row) => [row.releaseMbid, row.coverUrl !== null, row.date])).toEqual([["r4", true, "1989-05"], ["r2", true, "1989-05"], ["r5", false, "1989-05"]]);
  });

  test("a release comes with its songs and who sings them", async () => {
    answer([["/release/", {
      ...release("r9", "g9", "Demolition", "Various Artists", ["Compilation"], true), "label-info": [{ label: { name: "Nuclear Blast" } }],
      media: [{ tracks: [{ title: "One", length: 200000, recording: { id: "s1" }, "artist-credit": [{ name: "Kreator" }] }] }, { tracks: [{ title: "Two", recording: { id: "s2", length: 100000 }, "artist-credit": [{ name: "Sodom", joinphrase: " & " }, { name: "Tankard" }] }, { title: "Film", recording: { id: "v", video: true } }] }],
    }]]);
    const found = await graph.releaseWithSongs("8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f13");
    expect(found).toMatchObject({ title: "Demolition", label: "Nuclear Blast", types: ["Compilation"] });
    expect(found!.tracks.map((track) => [track.artist, track.name, track.durationMs])).toEqual([["Kreator", "One", 200000], ["Sodom & Tankard", "Two", 100000]]);
  });

  test("an artist without playlists is no failure, and is asked about once", async () => {
    answer([["/artist/77/playlists", { error: { type: "DataException", message: "This artist has no playlist", code: 800 } }]]);
    expect(await graph.catalogArtistPlaylists("77")).toEqual([]);
    expect(await graph.catalogArtistPlaylists("77")).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("a playlist with its songs, and cards without tiny ones", async () => {
    const song = { id: 9, title: "Fallen Angel of Doom", duration: 300, artist: { id: 1, name: "Blasphemy" } };
    answer([
      ["/search/playlist", { data: [{ id: 1, title: " War Metal ", nb_tracks: 40, user: { name: "Ann" }, picture_medium: "https://p/1" }, { id: 2, title: "try", nb_tracks: 2 }] }],
      ["/playlist/5", { id: 5, title: "War Metal", description: "Loud", nb_tracks: 1, fans: 12, creator: { name: "Ann" }, tracks: { data: [song] } }],
      ["/playlist/6", { error: { code: 800, message: "no data" } }],
    ]);
    expect(await graph.searchPlaylists("loud metal")).toEqual([{ id: "1", title: "War Metal", by: "Ann", coverUrl: "https://p/1", trackCount: 40 }]);
    expect(await graph.catalogPlaylist("5")).toMatchObject({ by: "Ann", fans: 12, tracks: [{ artist: "Blasphemy", durationMs: 300_000 }] });
    expect(await graph.catalogPlaylist("6")).toBeNull();
  });
});
