import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetConfigForTests } from "../src/config";
import { initDatabase } from "../src/db/database";
import { createJobFiles } from "../src/db/repositories/job-files";
import { createJob, updateJobStatus } from "../src/db/repositories/jobs";
import { betterFolder, saysNothing, tidyDownload } from "../src/services/tidy-download";

describe("folder names", () => {
  test("some say nothing", () => {
    for (const name of ["CD1", "CD 01", "Disc 2", "12 Vinyl 01", "Digital Media 01", "FLAC", "FLAC [24-96]", "24bit 96kHz", "Greatest Hits", "Live", "1989", "MP3 320kbps", "Music"]) expect([name, saysNothing(name)]).toEqual([name, true]);
    for (const name of ["Dummy", "CONCRETE JUNGLE [THE OST] (2024)", "Tori Amos", "Live at Leeds", "Discovery", "東京", "Queen - Greatest Hits"]) expect([name, saysNothing(name)]).toEqual([name, false]);
  });
  test("the nearest folder with the artist, then the album, then what was asked for", () => {
    expect(betterFolder("@@x\\music\\Bad Omens\\CONCRETE JUNGLE [THE OST] (2024)\\12 Vinyl 01\\02 - V.A.N.flac", "Bad Omens", "V.A.N")).toEqual(["Bad Omens", "CONCRETE JUNGLE [THE OST] (2024)", "12 Vinyl 01"]);
    expect(betterFolder("share\\Tori Amos - To Venus and Back\\CD 01\\11.flac", "Tori Amos", "To Venus and Back")).toEqual(["Tori Amos - To Venus and Back", "CD 01"]);
    expect(betterFolder("stuff/Anthology/CD1/01.flac", "The Band", "Anthology")).toEqual(["Anthology", "CD1"]);
    expect(betterFolder("x\\FLAC\\CD1\\01.flac", "Björk", "Post")).toEqual(["Björk", "Post", "CD1"]);
    expect(betterFolder("x\\Queen\\Greatest Hits\\01.flac", "Queen", "Greatest Hits")).toEqual(["Queen", "Greatest Hits"]);
    expect(betterFolder("Greatest Hits\\01.flac", "Queen", "Greatest Hits")).toEqual(["Queen", "Greatest Hits"]);
    expect(betterFolder("x\\Portishead\\Dummy\\11 Glory Box.flac", "Portishead", "Dummy")).toBeNull();
    expect(betterFolder("lonely.flac", "A", "B")).toBeNull();
  });
  test("names from strangers cannot lead out of the music folder", () => {
    for (const evil of ["Queen\\..\\..\\..\\etc\\CD1\\a.flac", "../../Queen/CD1/a.flac", "/etc/cron.d/Queen/CD1/a.flac"]) {
      const folders = betterFolder(evil, "Queen", "Jazz")!;
      expect(folders.some((part) => part === ".." || part === "." || /[\\/]/.test(part))).toBe(false);
    }
    expect(betterFolder("x\\FLAC\\CD1\\a.flac", "../..", "..")).toEqual(["Unknown artist", "Unknown album", "CD1"]);
  });
});

describe("a finished download", () => {
  const home = mkdtempSync(path.join(tmpdir(), "music-api-tidy-"));
  const music = path.join(home, "music");
  const put = (file: string, text: string) => { mkdirSync(path.dirname(path.join(music, file)), { recursive: true }); writeFileSync(path.join(music, file), text); };
  const at = (file: string) => (existsSync(path.join(music, file)) ? readFileSync(path.join(music, file), "utf8") : null);
  const finish = (artist: string, title: string, files: Array<[string, number]>, status: "completed" | "partial_failure" = "completed") => {
    const job = createJob({ candidateId: "", artist, releaseTitle: title });
    createJobFiles(files.map(([remote, size]) => ({ jobId: job.id, logicalFilename: remote.split("\\").at(-1)!, remoteFilename: remote, size, kind: "audio" }) as never));
    updateJobStatus(job.id, status);
    return tidyDownload(job.id);
  };
  let databaseBefore: string | undefined;
  beforeAll(() => {
    databaseBefore = process.env.DATABASE_PATH;
    Object.assign(process.env, { DATABASE_PATH: path.join(home, "test.sqlite"), LIBRARY_MUSIC_PATH: music });
    resetConfigForTests();
    initDatabase();
  });
  // Put back what was there: the next test file must not be left with a folder that is gone.
  afterAll(() => {
    delete process.env.LIBRARY_MUSIC_PATH;
    if (databaseBefore === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = databaseBefore;
    resetConfigForTests();
    rmSync(home, { recursive: true, force: true });
  });

  test("moves out of a folder shared with others, and leaves theirs alone", async () => {
    put("CD1/01 Other.flac", "other");
    put("CD1/folder.jpg", "their cover");
    put("CD1/01 Bliss.flac", "bliss");
    put("CD1/folder_638712345678901234.jpg", "our cover!");
    const base = "@@a\\Tori Amos\\To Venus and Back\\CD1\\";
    expect(await finish("Tori Amos", "To Venus and Back", [[`${base}01 Bliss.flac`, 5], [`${base}folder.jpg`, 10]])).toBe(2);
    expect(at("Tori Amos/To Venus and Back/CD1/01 Bliss.flac")).toBe("bliss");
    expect(at("Tori Amos/To Venus and Back/CD1/folder.jpg")).toBe("our cover!");
    expect(at("CD1/01 Other.flac")).toBe("other");
    expect(at("CD1/folder.jpg")).toBe("their cover");
  });
  test("the empty folder goes", async () => {
    put("Disc 2/01.flac", "one");
    expect(await finish("Air", "Moon Safari", [["x\\Air\\Moon Safari\\Disc 2\\01.flac", 3]])).toBe(1);
    expect(existsSync(path.join(music, "Disc 2"))).toBe(false);
  });
  test("never overwrites, and leaves files of another size and unfinished downloads alone", async () => {
    put("CD3/01.flac", "new");
    put("Air/Pocket/CD3/01.flac", "old");
    expect(await finish("Air", "Pocket", [["x\\Air\\Pocket\\CD3\\01.flac", 3]])).toBe(0);
    expect(at("Air/Pocket/CD3/01.flac")).toBe("old");
    expect(at("CD3/01.flac")).toBe("new");
    put("CD4/01.flac", "not the one");
    expect(await finish("Air", "Talkie", [["x\\Air\\Talkie\\CD4\\01.flac", 3]])).toBe(0);
    put("CD5/01.flac", "new");
    expect(await finish("Air", "Virgin", [["x\\Air\\Virgin\\CD5\\01.flac", 3]], "partial_failure")).toBe(0);
    expect(at("CD5/01.flac")).toBe("new");
  });
  test("a folder that names the album stays", async () => {
    put("Dummy/11 Glory Box.flac", "box");
    expect(await finish("Portishead", "Dummy", [["x\\Portishead\\Dummy\\11 Glory Box.flac", 3]])).toBe(0);
    expect(at("Dummy/11 Glory Box.flac")).toBe("box");
  });
});
