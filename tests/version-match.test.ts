import { describe, expect, test } from "bun:test";
import { judgeRelease, judgeTrackFile, parseTitle, trackQueries, type JudgedFile, type WantedTrack } from "../src/domain/version-match";
import { allowedReplacements, judgeCandidates } from "../src/domain/candidate-judging";
import { mergeDiscFolders, selectMatchedTrackFiles, toCandidateFile, type RawCandidate } from "../src/domain/candidates";

const flac = (filename: string, lengthSeconds?: number): JudgedFile => ({
  filename, size: 30_000_000, extension: ".flac", lengthSeconds, bitDepth: 16,
});
const mp3 = (filename: string, lengthSeconds: number, bitRate: number): JudgedFile => ({
  filename, size: 1, extension: ".mp3", lengthSeconds, bitRate,
});
const verdict = (file: JudgedFile, wanted: WantedTrack) => judgeTrackFile(file, wanted).verdict;

const roads: WantedTrack = { artist: "Portishead", title: "Roads", album: "Dummy", durationMs: 305_000 };
const creep: WantedTrack = { artist: "Radiohead", title: "Creep", album: "Pablo Honey", durationMs: 238_000 };

describe("parseTitle", () => {
  test("takes version notes off, not the song's own words", () => {
    expect(parseTitle("Heroes - 2017 Remaster").core).toBe("Heroes");
    expect(parseTitle("Insomnia - Radio Edit")).toMatchObject({ core: "Insomnia", qualifier: "Radio Edit" });
    expect(parseTitle("Stan (feat. Dido)").core).toBe("Stan");
    expect(parseTitle("(I Can't Get No) Satisfaction - Mono Version").core).toBe("(I Can't Get No) Satisfaction");
    expect(parseTitle("Live Forever").core).toBe("Live Forever");
    expect(parseTitle("Alone (Again Or)").core).toBe("Alone (Again Or)");
  });
});

describe("judgeTrackFile", () => {
  test("accepts the album version", () => {
    expect(verdict(flac("Music\\Portishead\\Dummy\\08 Roads.flac", 304), roads)).toBe("sure");
    expect(verdict(mp3("mp3\\Portishead - Roads.mp3", 306, 320), roads)).toBe("sure");
  });

  test.each([
    ["x\\Portishead\\Roseland NYC\\10 - Portishead - Roads (Live).mp3", 305],
    ["x\\2001 - Meisterwerk II\\09 - Roads (Portishead Cover).mp3", 305],
    ["x\\Portishead - Roads (Golan Zocher Bootleg).mp3", 305],
    ["x\\Portishead - Roads (Acoustic).mp3", 305],
    ["x\\Portishead - Roads (Karaoke Version).mp3", 305],
    ["x\\Portishead - Roads (Instrumental).mp3", 305],
    ["x\\Portishead - Roads (sped up).mp3", 305],
    ["x\\Portishead - Roads.mp3", 350],
    ["x\\Portishead - Sour Times.mp3", 305],
  ])("rejects %s", (name, length) => {
    expect(verdict(mp3(name, length, 320), roads)).toBe("reject");
  });

  test("a live folder is enough to reject when the length differs", () => {
    expect(verdict(flac("Portishead\\1998 Live in Roskilde\\05 Roads.flac", 312), roads)).toBe("reject");
    expect(verdict(flac("Portishead\\2008-04-26 Indio\\05 Roads.flac", 312), roads)).toBe("reject");
  });

  test("unknown length or poor quality is never sure", () => {
    expect(verdict(flac("Portishead\\Dummy\\08 Roads.flac"), roads)).toBe("likely");
    expect(verdict(mp3("Portishead\\Dummy\\08 Roads.mp3", 305, 128), roads)).toBe("likely");
  });

  test("the radio edit is right only when its length is what was asked for", () => {
    const edit: WantedTrack = { artist: "Faithless", title: "Insomnia - Radio Edit", durationMs: 215_000 };
    const album: WantedTrack = { artist: "Faithless", title: "Insomnia", album: "Reverence", durationMs: 525_000 };
    const file = flac("x\\Faithless - Insomnia (Radio Edit).flac", 214);
    expect(verdict(file, edit)).toBe("sure");
    expect(verdict(file, album)).toBe("reject");
    expect(verdict(flac("x\\Faithless - Insomnia.flac", 214), edit)).toBe("sure");
  });

  test("a clean or radio version ranks below the normal one", () => {
    const plain = judgeTrackFile(flac("Radiohead\\Pablo Honey\\02 Creep.flac", 238), creep);
    const radio = judgeTrackFile(flac("Radiohead\\Pablo Honey\\13 Creep (Radio Edit).flac", 238), creep);
    expect(plain.score).toBeGreaterThan(radio.score);
  });

  test("a wanted remix needs that remixer", () => {
    const wanted: WantedTrack = { artist: "Darude", title: "Sandstorm - Dallas Superstars Remix", durationMs: 400_000 };
    expect(verdict(flac("x\\Darude - Sandstorm (Dallas Superstars Remix).flac", 400), wanted)).toBe("sure");
    expect(verdict(flac("x\\Darude - Sandstorm (JS16 Remix).flac", 400), wanted)).toBe("reject");
    expect(verdict(flac("x\\Darude - Sandstorm.flac", 300), wanted)).toBe("reject");
  });

  test("words in the song's own title are not version notes", () => {
    const wanted: WantedTrack = { artist: "Oasis", title: "Live Forever", album: "Definitely Maybe", durationMs: 276_000 };
    expect(verdict(flac("Oasis\\Definitely Maybe\\03 Live Forever.flac", 276), wanted)).toBe("sure");
    const hole: WantedTrack = { artist: "Hole", title: "Violet", album: "Live Through This", durationMs: 204_000 };
    expect(verdict(flac("Hole\\Live Through This\\01 Violet.flac", 204), hole)).toBe("sure");
  });

  test("another song that merely contains the title is refused", () => {
    const wanted: WantedTrack = { artist: "Robert Miles", title: "Children", durationMs: 425_000 };
    expect(verdict(mp3("x\\Children Should be Dancing (Robert Miles vs Bee Gees).mp3", 425, 320), wanted)).toBe("reject");
  });
});

describe("judgeRelease", () => {
  const wanted = { artist: "Portishead", title: "Dummy", trackCount: 11, tracks: [{ title: "Roads", durationMs: 305_000 }] };
  const album = (n: number, length = 304) =>
    Array.from({ length: n }, (_, i) => flac(`Portishead\\Dummy\\${i + 1} ${i === 7 ? "Roads" : `Song ${i}`}.flac`, i === 7 ? length : 200));

  test("accepts a complete album and refuses an incomplete one", () => {
    expect(judgeRelease("Portishead\\Dummy", album(11), wanted).verdict).toBe("sure");
    expect(judgeRelease("Portishead\\Dummy", album(10), wanted).verdict).toBe("likely");
    expect(judgeRelease("Portishead\\Dummy", album(5), wanted).verdict).toBe("reject");
  });

  test("refuses live, remix and other albums", () => {
    expect(judgeRelease("Portishead\\Dummy (Live)", album(11), wanted).verdict).toBe("reject");
    expect(judgeRelease("Portishead\\Dummy Remixes", album(11), wanted).verdict).toBe("reject");
    expect(judgeRelease("Portishead\\Third", album(11), wanted).verdict).toBe("reject");
    expect(judgeRelease("Portishead\\Dummy", album(11, 350), wanted).verdict).toBe("reject");
  });
});

describe("ranking and failover", () => {
  const peer = (name: string, directory: string, files: Array<[string, number]>, fast = true): RawCandidate => ({
    peer: name, directory, uploadSpeed: fast ? 9_000_000 : 100, freeUploadSlots: fast, queueLength: 0,
    files: files.map(([f, length]) => toCandidateFile({ filename: `${directory}\\${f}`, size: 30_000_000, length, bitDepth: 16 })),
  });

  test("the right version from a slow person beats a wrong one from a fast person", () => {
    const ranked = judgeCandidates(
      [
        peer("fast", "Radiohead\\Live Box", Array.from({ length: 30 }, (_, i) => [`${i} Creep (Live).flac`, 260] as [string, number])),
        peer("slow", "Radiohead\\Pablo Honey", [["02 Creep.flac", 238]], false),
      ],
      { ...creep, releaseType: "track" },
    );
    expect(ranked[0]!.raw.peer).toBe("slow");
    expect(ranked[0]!.match.verdict).toBe("sure");
    expect(ranked[1]!.match.verdict).toBe("reject");
    expect(ranked[1]!.score).toBeLessThan(ranked[0]!.score);
  });

  test("a sure pick is never replaced by a guess", () => {
    const row = (id: string, verdict: string) => ({ id, raw_json: JSON.stringify({ match: { verdict } }) });
    const pool = [row("a", "sure"), row("b", "likely"), row("c", "reject"), { id: "old", raw_json: null }];
    expect(allowedReplacements(pool, "sure").map((c) => c.id)).toEqual(["a", "old"]);
    expect(allowedReplacements(pool, "likely").map((c) => c.id)).toEqual(["a", "b", "old"]);
  });

  test("CD1 and CD2 become one release", () => {
    const merged = mergeDiscFolders([
      peer("p", "The Wall\\CD1", [["1 In the Flesh.flac", 200]]),
      peer("p", "The Wall\\CD2", [["1 Hey You.flac", 280]]),
      peer("q", "The Wall\\CD1", [["1 In the Flesh.flac", 200]]),
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ directory: "The Wall", merged: true });
    expect(merged[0]!.files).toHaveLength(2);
    expect(merged[1]!.directory).toBe("The Wall\\CD1");
  });

  test("the file the search chose is the one downloaded", () => {
    const files = peer("p", "d", [["Creep (Live).flac", 250], ["Creep.flac", 238]]).files;
    expect(selectMatchedTrackFiles(files, "Creep", "d\\Creep.flac")[0]!.filename).toBe("d\\Creep.flac");
    expect(selectMatchedTrackFiles(files.slice(0, 1), "Creep")).toHaveLength(0);
  });
});

describe("trackQueries", () => {
  test("asks for the bare song, and for the album when the artist is blocked", () => {
    expect(trackQueries({ artist: "David Bowie", title: "Heroes - 2017 Remaster", album: "\"Heroes\" (2017 Remaster)" })).toEqual([
      "David Bowie Heroes", "David Bowie Heroes flac",
    ]);
    expect(trackQueries({ artist: "Radiohead", title: "Creep", album: "Pablo Honey" })[2]).toBe("Pablo Honey Creep");
    expect(trackQueries({ artist: "Darude", title: "Sandstorm - JS16 Remix" })[0]).toBe("Darude Sandstorm js16 remix");
  });
  test("an apostrophe parts two words", () => {
    const asked = (title: string, artist = "A") => trackQueries({ artist, title })[0];
    expect(asked("La volpe d'oro", "Murmur Mori")).toBe("Murmur Mori La volpe oro");
    expect(asked("Ain’t No Sunshine", "Bill Withers")).toBe("Bill Withers Ain t No Sunshine");
    expect(asked("I'm on Fire", "Guns N' Roses")).toBe("Guns N Roses I m on Fire");
  });
});

describe("when MP3 is wanted", () => {
  const folder = (peer: string, ext: string, rates: Array<number | undefined>, size = 30_000_000): RawCandidate => ({
    peer, directory: `Portishead\\Dummy ${peer}`, uploadSpeed: 2_000_000, freeUploadSlots: true, queueLength: 0,
    files: rates.map((bitRate, i) => toCandidateFile({ filename: `Portishead\\Dummy ${peer}\\${i + 1} ${i === 0 ? "Roads" : `Song ${i}`}.${ext}`, size, length: i === 0 ? 305 : 200, ...(bitRate ? { bitRate } : {}) })),
  });
  const wanted = { artist: "Portishead", title: "Dummy", releaseType: "album", trackCount: 3, tracks: [{ title: "Roads", duration_ms: 305_000 }] };
  const all = [folder("flac", "flac", [undefined, undefined, undefined]), folder("c", "mp3", [128, 128, 128]), folder("d", "mp3", [192, 192, 192]), folder("a", "mp3", [251, 238, 262]), folder("b", "mp3", [320, 320, 320])];

  test("V0, then 320, then down, and lossless only before the poor ones", () => {
    const score = new Map(judgeCandidates(all, { ...wanted, format: "mp3" }).map((row) => [row.raw.peer, row.score]));
    expect([...score].sort((x, y) => y[1] - x[1]).map(([peer]) => peer)).toEqual(["a", "b", "d", "flac", "c"]);
    expect(judgeCandidates(all, wanted)[0]!.raw.peer).toBe("flac");
    const wish = new Map(judgeCandidates(all, { ...wanted, format: "mp3" }).map((row) => [row.raw.peer, row.match.wish!]));
    expect([...wish].sort((x, y) => y[1] - x[1]).map(([peer]) => peer)).toEqual(["a", "b", "d", "flac", "c"]);
    expect(judgeCandidates(all, wanted)[0]!.match.wish).toBeUndefined();
  });
  test("an album says how it was made", () => {
    const sound = new Map(judgeCandidates(all, wanted).map((row) => [row.raw.peer, row.match]));
    expect(sound.get("a")).toMatchObject({ encoding: "V0", bitrate_kbps: 250 });
    expect(sound.get("b")).toMatchObject({ encoding: "CBR", bitrate_kbps: 320 });
    expect(sound.get("flac")).toMatchObject({ encoding: null });
  });
  test("a rate worked out from the size of the file is not taken for V0", () => {
    // 326 kbps with the cover inside is still 320, and so on.
    expect(judgeCandidates([folder("e", "mp3", [undefined], (326_000 * 305) / 8)], { ...wanted, trackCount: 1 })[0]!.match).toMatchObject({ encoding: "CBR", bitrate_kbps: 320 });
  });
  test("asks people for MP3", () => {
    expect(trackQueries({ ...creep, format: "mp3" })).toContain("Radiohead Creep mp3");
  });
});
