import { describe, expect, test } from "bun:test";
import { matchLibraryTrack } from "../src/domain/navidrome-matching";
import type { LibrarySong } from "../src/services/navidrome";

const song = (overrides: Partial<LibrarySong> = {}): LibrarySong => ({
  id: "song-1",
  title: "Teardrop",
  album: "Mezzanine",
  artist: "Massive Attack",
  albumId: "album-1",
  artistId: "artist-1",
  duration: 330,
  ...overrides,
});

describe("matchLibraryTrack", () => {
  test("exact artist, title, and duration is matched in Navidrome", () => {
    const result = matchLibraryTrack(
      { artist: "Massive Attack", title: "Teardrop", album: "Mezzanine", durationMs: 330000 },
      [song()]
    );
    expect(result.status).toBe("matched");
    expect(result.match?.navidromeId).toBe("song-1");
    expect(result.confidence).toBeGreaterThanOrEqual(0.9);
  });

  test("exact artist and title is matched even without duration", () => {
    const result = matchLibraryTrack(
      { artist: "Massive Attack", title: "Teardrop" },
      [song()]
    );
    expect(result.status).toBe("matched");
  });

  test("same title by a different artist is not found in Navidrome", () => {
    const result = matchLibraryTrack(
      { artist: "Portishead", title: "Teardrop", durationMs: 330000 },
      [song()]
    );
    expect(result.status).not.toBe("matched");
  });

  test("large duration mismatch prevents an otherwise exact match from being matched", () => {
    const result = matchLibraryTrack(
      { artist: "Massive Attack", title: "Teardrop", durationMs: 240000 },
      [song()]
    );
    expect(result.status).toBe("possible_match");
  });

  test("returns not_found when no plausible song exists", () => {
    const result = matchLibraryTrack(
      { artist: "Massive Attack", title: "Teardrop", durationMs: 330000 },
      [song({ title: "Angel", duration: 380 })]
    );
    expect(result.status).toBe("not_found");
  });

  test("version notes from streaming services do not hide a song that is there", () => {
    const heroes = song({ title: "Heroes", artist: "David Bowie", album: "Heroes", duration: 371 });
    expect(matchLibraryTrack({ artist: "David Bowie", title: "Heroes - 2017 Remaster", album: "Heroes (2017 Remaster)", durationMs: 371000 }, [heroes]).status).toBe("matched");
    const feat = song({ title: "Stan (feat. Dido)", artist: "Eminem", album: "The Marshall Mathers LP", duration: 404 });
    expect(matchLibraryTrack({ artist: "Eminem", title: "Stan", durationMs: 404000 }, [feat]).status).toBe("matched");
  });

  test("another version of the song is never passed off as the wanted one", () => {
    const live = song({ title: "Teardrop (Live)", duration: 331 });
    expect(matchLibraryTrack({ artist: "Massive Attack", title: "Teardrop", durationMs: 330000 }, [live]).status).not.toBe("matched");
    const remix = song({ title: "Teardrop (Mazaruni Dub One)", duration: 320 });
    expect(matchLibraryTrack({ artist: "Massive Attack", title: "Teardrop", durationMs: 330000 }, [remix, song()]).match?.navidromeId).toBe("song-1");
    const original = song({ title: "Blue Monday", artist: "New Order", duration: 447 });
    expect(matchLibraryTrack({ artist: "New Order", title: "Blue Monday - Hardfloor Remix", durationMs: 510000 }, [original]).status).not.toBe("matched");
  });
});
