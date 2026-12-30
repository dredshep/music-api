import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfigForTests } from "../src/config";
import { initDatabase } from "../src/db/database";
import { createRadio, generateStation } from "../src/services/radio";
import * as graph from "../src/services/music-graph";

const realFetch = globalThis.fetch;
let asked: string[] = [];
beforeAll(() => {
  process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), "closed-pool-")), "test.sqlite");
  resetConfigForTests();
  initDatabase();
});
afterAll(() => { globalThis.fetch = realFetch; });

const tracks = Array.from({ length: 24 }, (_, at) => ({ artist: `Band ${at % 8}`, title: `Song ${at}`, durationMs: 200_000, weight: 1 - at / 40, coverUrl: `https://covers.example/${at}` }));
const watch = () => { asked = []; globalThis.fetch = (async (input: unknown) => { asked.push(String(input)); return new Response("{}", { status: 404 }); }) as unknown as typeof fetch; };

test("a described station plays its own songs and asks nobody for more", async () => {
  watch();
  const { station, generation } = await createRadio({ name: "War metal", seeds: [{ type: "collection", label: "satanic war metal", metadata: { closed: true, tracks } }], settings: { length: 12 } });
  const own = new Set(tracks.map((track) => track.title));
  expect(generation!.tracks).toHaveLength(12);
  expect(generation!.tracks.every((track) => own.has(track.title))).toBe(true);
  expect(generation!.tracks[0]!.metadata.artworkUrl).toStartWith("https://covers.example/");
  expect(asked.filter((url) => /listenbrainz|musicbrainz|deezer/.test(url))).toEqual([]);
  // The next version has other songs first, not the same ones again.
  const next = await generateStation(station!.id);
  const before = new Set(generation!.tracks.map((track) => track.title));
  expect(next.tracks.filter((track) => !before.has(track.title)).length).toBeGreaterThanOrEqual(6);
});

test("an open collection still looks around", async () => {
  watch();
  await createRadio({ name: "Mine", seeds: [{ type: "collection", label: "mine", metadata: { tracks: tracks.slice(0, 2) } }], settings: { length: 5 } });
  expect(asked.some((url) => /listenbrainz|musicbrainz/.test(url))).toBe(true);
});

test("playlists by name leave out tiny and huge ones", async () => {
  const song = { id: 9, title: "Fallen Angel of Doom", duration: 300, artist: { id: 1, name: "Blasphemy" }, album: { id: 2, title: "Fallen Angel of Doom" } };
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/search/playlist")) return Response.json({ data: [{ id: 1, title: "War Metal", nb_tracks: 40 }, { id: 2, title: "two songs", nb_tracks: 2 }, { id: 3, title: "everything", nb_tracks: 2000 }] });
    return Response.json({ data: [song] });
  }) as unknown as typeof fetch;
  const lists = await graph.playlistsCalled("war metal");
  expect(lists.map((list) => list.title)).toEqual(["War Metal"]);
  expect(lists[0]!.tracks[0]).toMatchObject({ artist: "Blasphemy", durationMs: 300_000 });
});
