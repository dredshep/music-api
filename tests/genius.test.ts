import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sameArtist, titlesToTry } from "../src/domain/same-song";
import { findLyrics, forgetRest, lyricsFromPage, pickHit } from "../src/services/genius";
import { findBestMatches } from "../src/services/lrclib";

const PAGE = `<html><body><div class="Root"><div data-lyrics-container="true" class="x"><div data-exclude-from-selection="true"><button><span>2 Contributors</span></button><div><h2>Song Lyrics</h2></div></div>[Verse 1]<br/>First &quot;line&quot;<br/><a href="/1" data-x="a>b"><span>It&#x27;s <i>linked</i></span></a><br/><br/>Third</div>
<div data-exclude-from-selection="true"><div>Advert</div></div><script>var a = "<div>";</script><div data-lyrics-container="true" class="x">[Chorus]<br>Last &amp; done</div></div><div>You might also like</div></body></html>`;
const hit = (artist: string, title: string, more = {}) => ({ primary_artist_names: artist, title, path: "/song-lyrics", ...more });

describe("the page", () => {
  test("only the words, from every box", () => {
    expect(lyricsFromPage(PAGE)).toBe(`[Verse 1]\nFirst "line"\nIt's linked\n\nThird\n[Chorus]\nLast & done`);
  });
  test("a page without words", () => {
    expect(lyricsFromPage("<div>Nothing</div>")).toBe("");
    expect(lyricsFromPage('<div data-lyrics-container="true">[Instrumental]</div>')).toBe("");
  });
});

describe("the right song", () => {
  test("a subtitle or an edition does not matter", () => {
    expect(pickHit([hit("Wir sind Helden", "Le Vide (Von hier an blind)")], "Wir sind Helden", "Le Vide")).not.toBeNull();
    expect(pickHit([hit("Ulver", "Shadows")], "Ulver", "Shadows - 2011 Remaster")).not.toBeNull();
    expect(pickHit([hit("Ulver", "Shadows")], "Ulver", "Shadows (Remastered)")).not.toBeNull();
  });
  test("the exact title goes first", () => {
    const hits = [hit("A", "Song (Part 2)"), hit("A", "Song")];
    expect(pickHit(hits, "A", "Song")).toBe(hits[1]!);
  });
  test("another artist, another song, a remix and a translation are not it", () => {
    expect(pickHit([hit("Somebody", "Le Vide")], "Wir sind Helden", "Le Vide")).toBeNull();
    expect(pickHit([hit("Genius English Translations", "Wir sind Helden - Le Vide (English Translation)")], "Wir sind Helden", "Le Vide")).toBeNull();
    expect(pickHit([hit("Ulver", "Shadows of the Sun")], "Ulver", "Shadows")).toBeNull();
    expect(pickHit([hit("Ulver", "Shadows (Remix)")], "Ulver", "Shadows")).toBeNull();
  });
  test("shorter titles to look for", () => {
    expect(titlesToTry("Guten Tag (La Réclamation)")).toEqual(["Guten Tag (La Réclamation)", "Guten Tag"]);
    expect(titlesToTry("When the Wild Wind Blows (2015 Remaster)")).toEqual(["When the Wild Wind Blows"]);
    expect(titlesToTry("Shadows - 2011 Remaster")).toEqual(["Shadows"]);
    expect(titlesToTry("El Bar Provoca (House Remix)")).toEqual(["El Bar Provoca (House Remix)"]);
    expect(titlesToTry("(I Can't Get No) Satisfaction")).toEqual(["(I Can't Get No) Satisfaction"]);
    expect(titlesToTry("Lethe")).toEqual(["Lethe"]);
  });
  test("songs by more than one artist", () => {
    expect(sameArtist("Sega Bodega", "Sega Bodega & Vashti Bunyan")).toBe(true);
    expect(sameArtist("Sega Bodega feat. Somebody", "Sega Bodega")).toBe(true);
    expect(sameArtist("Florence and the Machine", "Florence + The Machine")).toBe(true);
    expect(sameArtist("The Cure", "Cure")).toBe(true);
    expect(sameArtist("Air", "Air Supply")).toBe(false);
    expect(sameArtist("", "Air")).toBe(false);
  });
});

describe("asking Genius", () => {
  const real = globalThis.fetch;
  let asked: string[] = [];
  const answer = (reply: (address: string) => Response) => {
    globalThis.fetch = (async (address: string) => { asked.push(address); return reply(address); }) as unknown as typeof fetch;
  };
  const search = (...hits: unknown[]) => Response.json({ response: { sections: [{ hits: hits.map((result) => ({ result })) }] } });
  beforeEach(() => { asked = []; forgetRest(); });
  afterEach(() => { globalThis.fetch = real; forgetRest(); });

  test("finds the song and reads its page", async () => {
    answer((address) => (address.includes("/api/search/") ? search(hit("Ulver", "Shadows")) : new Response(PAGE)));
    expect(await findLyrics("Ulver", "Shadows")).toMatchObject({ artist: "Ulver", title: "Shadows", url: "https://genius.com/song-lyrics" });
    expect(asked).toHaveLength(2);
  });
  test("a subtitle that Genius does not know is left out of the second search", async () => {
    answer((address) => (!address.includes("/api/search/") ? new Response(PAGE) : address.includes("clamation") ? search() : search(hit("Wir sind Helden", "Guten Tag"))));
    expect(await findLyrics("Wir sind Helden", "Guten Tag (La Réclamation)")).toMatchObject({ title: "Guten Tag" });
    expect(asked).toHaveLength(3);
  });
  test("LRCLIB is asked again without the subtitle, and only for the same song", async () => {
    const row = (id: number, artistName: string, trackName: string) => ({ id, artistName, trackName, albumName: "", duration: 216, instrumental: false, plainLyrics: "a", syncedLyrics: "[00:01.00]a" });
    const lrclib = (address: string) => (address.includes("/get") ? new Response("", { status: 404 })
      : Response.json(new URL(address).searchParams.get("track_name") === "Guten Tag" ? [row(1, "Somebody", "Guten Tag"), row(2, "Wir Sind Helden", "Guten Tag")] : []));
    answer(lrclib);
    const found = await findBestMatches({ artist: "Wir sind Helden", title: "Guten Tag (La Réclamation)", durationS: 216 });
    expect(found.map((one) => one.lrclibId)).toEqual([2]);
    expect(await findBestMatches({ artist: "Wir sind Helden", title: "Guten Tag (House Remix)" })).toEqual([]);
  });
  test("no page is opened for another song or an instrumental", async () => {
    answer(() => search(hit("Somebody", "Shadows"), hit("Ulver", "Shadows", { instrumental: true })));
    expect(await findLyrics("Ulver", "Shadows")).toBeNull();
    expect(asked).toHaveLength(1);
  });
  test("after it refuses, it is left alone", async () => {
    answer(() => new Response("no", { status: 403 }));
    await expect(findLyrics("Ulver", "Shadows")).rejects.toThrow("403");
    await expect(findLyrics("Ulver", "Shadows")).rejects.toThrow("moment ago");
    expect(asked).toHaveLength(1);
  });
  test("a page that is made in another way is an error, not a song without words", async () => {
    answer((address) => (address.includes("/api/search/") ? search(hit("Ulver", "Shadows")) : new Response("<main>new</main>")));
    await expect(findLyrics("Ulver", "Shadows")).rejects.toThrow("could not be read");
  });
});
