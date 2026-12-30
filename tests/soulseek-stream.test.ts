import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "slsk-stream-"));
const music = join(base, "music");
const incoming = join(base, "incoming");
mkdirSync(music);
Object.assign(process.env, { API_KEY: process.env.API_KEY ?? "test-key-test-key-test-key-test-key", DATABASE_PATH: join(base, "test.sqlite"), NAVIDROME_URL: "http://navidrome.invalid", NAVIDROME_USERNAME: "x", NAVIDROME_PASSWORD: "x", SLSKD_URL: "http://slskd.invalid", SLSKD_API_KEY: "x", STREAM_INCOMING_PATH: incoming });

const realFetch = globalThis.fetch;
let api: typeof import("../src/services/soulseek-stream");
beforeAll(async () => {
  const { loadConfig } = await import("../src/config");
  (loadConfig() as { LIBRARY_MUSIC_PATH: string }).LIBRARY_MUSIC_PATH = music;
  (await import("../src/db/database")).initDatabase();
  api = await import("../src/services/soulseek-stream");
  Object.assign(api.timing, { pollMs: 5, startMs: 60, stalledMs: 60, fetchMs: 3_000, searchMs: 500 });
});
afterEach(() => { globalThis.fetch = realFetch; });

const file = (name: string, size = 300_000) => ({ filename: `@@x\\Music\\Murmur Mori - La morte\\${name}`, size, length: 188, bitRate: 320 });
const person = (username: string, files: object[], more: object = {}) => ({ username, fileCount: files.length, lockedFileCount: 0, hasFreeUploadSlot: true, uploadSpeed: 1_000_000, queueLength: 0, files, lockedFiles: [], ...more });

/** A little slskd. `how` says what each person does when asked for a file. */
function stand(people: ReturnType<typeof person>[], how: Record<string, "sends" | "silent" | "fails">) {
  const log: string[] = [];
  const transfers = new Map<string, { id: string; filename: string; size: number; state: string; bytesTransferred: number; requestedAt: string }[]>();
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const at = url.pathname.replace(/^\/api\/[^/]+/, "");
    const method = init?.method ?? "GET";
    if (at === "/searches" && method === "POST") { log.push(`search ${JSON.parse(String(init!.body)).searchText}`); return Response.json({ id: "s1", state: "Requested" }); }
    if (at === "/searches/s1" && method === "DELETE") { log.push("search removed"); return new Response(null, { status: 204 }); }
    if (at === "/searches/s1/responses") return Response.json(people);
    if (at === "/searches/s1") return Response.json({ id: "s1", state: "Completed, TimedOut", fileCount: 1 });
    const user = decodeURIComponent(at.split("/")[3] ?? "");
    const list = transfers.get(user) ?? [];
    if (method === "POST") {
      const [wanted] = JSON.parse(String(init!.body)) as { filename: string; size: number }[];
      log.push(`ask ${user}`);
      const sends = how[user] === "sends";
      if (sends) {
        const [folder, name] = wanted!.filename.split("\\").slice(-2) as [string, string];
        mkdirSync(join(music, folder), { recursive: true });
        writeFileSync(join(music, folder, existsSync(join(music, folder, name)) ? name.replace(".mp3", "_639000000000000000.mp3") : name), "n".repeat(wanted!.size));
      }
      transfers.set(user, [...list, { id: `t-${user}`, ...wanted!, state: sends ? "Completed, Succeeded" : how[user] === "fails" ? "Completed, Errored" : "Queued, Remotely", bytesTransferred: sends ? wanted!.size : 0, requestedAt: new Date().toISOString() }]);
      return Response.json({});
    }
    if (method === "DELETE") { if (url.searchParams.get("remove")) log.push(`forget ${user}`); return new Response(null, { status: 204 }); }
    return Response.json({ username: user, directories: [{ directory: "d", fileCount: list.length, files: list }] });
  }) as unknown as typeof fetch;
  return { log, transfers };
}

let count = 0;

describe("who to ask", () => {
  const responses = (rows: ReturnType<typeof person>[]) => rows.map(({ hasFreeUploadSlot, ...row }: any) => ({ ...row, freeUploadSlots: hasFreeUploadSlot ? 1 : 0 }));
  test("somebody free and quick comes first, and other songs or whole albums are left out", () => {
    const peers = api.rankPeers(responses([
      person("busy", [file("07 - Ai Vist Lo Lop.mp3")], { hasFreeUploadSlot: false, queueLength: 9 }),
      person("slow", [file("07 - Ai Vist Lo Lop.mp3")], { uploadSpeed: 60_000 }),
      person("quick", [file("07 - Ai Vist Lo Lop.mp3"), file("08 - Something Else.mp3")]),
      person("huge", [file("07 - Ai Vist Lo Lop.flac", 400_000_000)]),
      person("live", [file("07 - Ai Vist Lo Lop (Live).mp3")]),
      person("cover", [{ ...file("x"), filename: "@@x\\Other Band\\Songs\\Ai Vist Lo Lop.mp3" }]),
      person("picture", [file("Ai Vist Lo Lop.jpg")]),
    ]) as never, { artist: "Murmur Mori", title: "Ai vist lo lop" });
    expect(peers.map((peer) => peer.username)).toEqual(["quick", "slow", "busy"]);
  });
});

describe("getting a song", () => {
  beforeEach(() => { count++; });
  // Every test gets a song of its own, because the people are remembered.
  const song = () => ({ artist: "Murmur Mori", title: `Song ${"abcdefgh"[count]}lop` });
  const named = () => file(`0${count} - ${song().title}.mp3`);

  test("asks the next one when the first stays silent, and leaves nothing in the library", async () => {
    const { log } = stand([person("silent", [named()], { uploadSpeed: 9_000_000 }), person("sender", [named()])], { silent: "silent", sender: "sends" });
    const found = await api.findSoulseekSong(song());
    expect(found).toMatchObject({ people: 2 });
    expect((await api.fetchSoulseekSong(found!.id)).bytes).toBe(300_000);
    expect(log).toEqual([`search Murmur Mori ${song().title}`, "search removed", "ask silent", "forget silent", "ask sender", "forget sender"]);
    expect(readFileSync(join(incoming, `${found!.id}.mp3`)).length).toBe(300_000);
    expect(readdirSync(music)).toEqual([]);
  });

  test("a file the user already has stays where it is", async () => {
    const folder = join(music, "Murmur Mori - La morte");
    mkdirSync(folder, { recursive: true });
    const mine = join(folder, `0${count} - ${song().title}.mp3`);
    writeFileSync(mine, "m".repeat(300_000));
    const { utimesSync } = await import("node:fs");
    utimesSync(mine, new Date(0), new Date(0));
    await Bun.sleep(2_100); // ctime cannot be set, and the search looks two seconds back.
    stand([person("sender", [named()])], { sender: "sends" });
    const found = await api.findSoulseekSong(song());
    await api.fetchSoulseekSong(found!.id);
    expect(readFileSync(mine, "utf8")[0]).toBe("m");
    expect(readdirSync(folder)).toEqual([`0${count} - ${song().title}.mp3`]);
  }, 10_000);

  test("a download of the user's own is not touched", async () => {
    const { log, transfers } = stand([person("both", [named()])], { both: "sends" });
    const found = await api.findSoulseekSong(song());
    transfers.set("both", [{ id: "theirs", filename: named().filename, size: 300_000, state: "InProgress", bytesTransferred: 5, requestedAt: "2026-01-01" }]);
    await expect(api.fetchSoulseekSong(found!.id)).rejects.toThrow("Nobody on Soulseek");
    expect(log.filter((row) => row !== "search removed" && !row.startsWith("search"))).toEqual([]);
  });

  test("nobody has it", async () => {
    stand([], {});
    expect(await api.findSoulseekSong(song())).toBeNull();
  });
});
