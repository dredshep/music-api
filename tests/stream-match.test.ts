import { describe, expect, test } from "bun:test";
import { judgeStream, rankStreams, type StreamCandidate } from "../src/domain/stream-match";

const roads = { artist: "Portishead", title: "Roads", album: "Dummy", durationMs: 305_000 };
const upload = (id: string, title: string, artist: string, seconds: number, album: string | null = null): StreamCandidate => ({ source: "yt", id, title, artist, album, seconds });

describe("rankStreams", () => {
  test("puts the album version first and leaves other versions out", () => {
    const ranked = rankStreams([
      upload("live", "Roads (Live)", "Portishead", 352, "Roseland NYC Live"),
      upload("cover", "Roads", "Some Tribute Band", 304),
      upload("video", "Portishead - Roads (Official Video)", "PortisheadVEVO", 307),
      upload("album", "Roads", "Portishead", 305, "Dummy"),
      upload("sped", "Portishead - Roads (sped up)", "edits4u", 304),
    ], roads);
    expect(ranked.map((row) => row.id)).toEqual(["album", "video"]);
    expect(ranked[0]!.verdict).toBe("sure");
  });

  test("keeps a video with a short intro as the last resort", () => {
    expect(judgeStream(upload("a", "Portishead - Roads", "someone", 322), roads).verdict).toBe("likely");
    expect(judgeStream(upload("a", "Portishead - Roads", "someone", 400), roads).verdict).toBe("reject");
  });

  test("gives the live version when that is what was asked for", () => {
    const wanted = { artist: "Portishead", title: "Roads - Live", album: "Roseland NYC Live", durationMs: 351_000 };
    expect(rankStreams([upload("album", "Roads", "Portishead", 305, "Dummy"), upload("live", "Roads (Live)", "Portishead", 352, "Roseland NYC Live")], wanted)[0]!.id).toBe("live");
  });

  test("works without a known length", () => {
    expect(rankStreams([upload("x", "Roads", "Portishead", 305)], { artist: "Portishead", title: "Roads" })[0]!.id).toBe("x");
  });
});

describe("kept copies", () => {
  test("names never leave their folder", async () => {
    const { safeName } = await import("../src/domain/safe-name");
    expect(safeName("../../etc/passwd", "x")).not.toContain("/");
    expect(safeName("..", "Untitled")).toBe("Untitled");
    expect(safeName("AC/DC", "x")).toBe("AC DC");
    expect(safeName("What?", "x")).toBe("What");
    expect(safeName("   ", "Singles")).toBe("Singles");
  });
});
