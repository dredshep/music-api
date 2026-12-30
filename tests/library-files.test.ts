import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderPicture, forgetLibraryFilesForTests, libraryFiles, pictureRank } from "../src/services/library-files";

describe("Where songs are on the disk", () => {
  const real = globalThis.fetch;
  let songs: Array<{ id: string; path: string; missing?: boolean }>;
  let scan: { scanning: boolean; count: number; lastScan: string };
  let reads: number;

  beforeEach(() => {
    forgetLibraryFilesForTests();
    songs = Array.from({ length: 2500 }, (_, at) => ({ id: `s${at}`, path: `Folder/${at}.mp3` }));
    scan = { scanning: false, count: 2500, lastScan: "2026-01-01T00:00:00Z" };
    reads = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname === "/auth/login") return Response.json({ token: "t" });
      if (url.pathname === "/rest/getScanStatus") return Response.json({ "subsonic-response": { status: "ok", scanStatus: scan } });
      if (url.pathname !== "/api/song") return new Response("{}", { status: 404 });
      reads += 1;
      return Response.json(songs.slice(Number(url.searchParams.get("_start")), Number(url.searchParams.get("_end"))));
    }) as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = real; });

  test("reads all parts, once for each scan", async () => {
    const first = await libraryFiles();
    expect(first.files).toHaveLength(2500);
    expect(first.files[2400]).toEqual(["s2400", "Folder/2400.mp3"]);
    await libraryFiles();
    expect(reads).toBe(2);
  });

  test("another scan with the same files keeps the version", async () => {
    const { version } = await libraryFiles();
    scan.lastScan = "2026-01-01T01:00:00Z";
    expect((await libraryFiles()).version).toBe(version);
    expect(reads).toBe(4);
    songs[0]!.path = "Elsewhere/0.mp3";
    scan.lastScan = "2026-01-01T02:00:00Z";
    expect((await libraryFiles()).version).not.toBe(version);
  });

  test("waits for the end of a scan, and leaves out files that are gone", async () => {
    songs[1]!.missing = true;
    expect((await libraryFiles()).files).toHaveLength(2499);
    scan = { scanning: true, count: 12, lastScan: "2026-01-01T03:00:00Z" };
    await libraryFiles();
    expect(reads).toBe(2);
  });
});

describe("The picture in a folder", () => {
  let root: string;
  const put = (path: string, text = "x") => {
    mkdirSync(join(root, "music", path, ".."), { recursive: true });
    writeFileSync(join(root, "music", path), text);
  };
  const read = async (folder: string) => (await folderPicture(join(root, "music"), folder))?.text() ?? null;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "folder-picture-")); mkdirSync(join(root, "music")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("prefers the front, and looks in the folders of the discs", async () => {
    put("Hits/CD 1/back.jpg", "back");
    put("Hits/CD 1/frontal.jpg", "front");
    put("Hits/CD 2/cover.jpg", "second");
    expect(await read("Hits")).toBe("front");
    put("Hits/scan.png", "loose");
    put("Hits/folder.jpg", "folder");
    expect(await read("Hits")).toBe("folder");
  });

  test("only looks inside the library", async () => {
    writeFileSync(join(root, "cover.jpg"), "secret");
    put("Album/song.mp3");
    symlinkSync(join(root, "cover.jpg"), join(root, "music/Album/cover.jpg"));
    expect(await read("..")).toBeNull();
    expect(await read("Album/../..")).toBeNull();
    expect(await read("/")).toBeNull();
    expect(await read("Album")).toBeNull();
    expect(await read("Nothing")).toBeNull();
  });

  test("knows what is no cover", () => {
    expect(["back.jpg", "CD1.jpg", "AlbumArtSmall.jpg", "Hits - back.png"].map(pictureRank)).toEqual([0, 0, 0, 0]);
    expect(pictureRank("frontal.jpg")).toBeGreaterThan(pictureRank("Hits front cover.jpg"));
    expect(pictureRank("Hits front cover.jpg")).toBeGreaterThan(pictureRank("scan 3.jpg"));
  });
});
