/** Manager-only: which upload is the song that was asked for, and keeping a copy of it. */
import { mkdir, rename, rm, rmdir, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { loadConfig } from "../config";
import { judgeStream, rankStreams } from "../domain/stream-match";
import { AppError } from "../middleware/errors";
import * as navidrome from "../services/navidrome";

export const streamRoutes = new Hono();

const body = z.object({
  wanted: z.object({
    artist: z.string().min(1).max(500),
    title: z.string().min(1).max(500),
    album: z.string().max(500).nullish(),
    duration_ms: z.number().int().min(0).nullish(),
    explicit: z.boolean().nullish(),
  }),
  candidates: z.array(z.object({
    source: z.string().max(10),
    id: z.string().max(40),
    title: z.string().max(1000),
    artist: z.string().max(1000),
    album: z.string().max(1000).nullish(),
    seconds: z.number().min(0).nullish(),
    explicit: z.boolean().optional(),
  })).max(100),
  /** Also return the ones that were turned down, with the reason. */
  all: z.boolean().optional(),
});

streamRoutes.post("/streams/judge", async (c) => {
  const parsed = body.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", parsed.error.issues.map((issue) => issue.message).join("; "), 400);
  const { wanted, candidates, all } = parsed.data;
  const track = {
    artist: wanted.artist,
    title: wanted.title,
    album: wanted.album || undefined,
    durationMs: wanted.duration_ms || undefined,
    explicit: wanted.explicit ?? undefined,
  };
  const ranked = rankStreams(candidates, track);
  const rejected = all ? candidates.map((candidate) => judgeStream(candidate, track)).filter((row) => row.verdict === "reject") : [];
  return c.json({ results: [...ranked, ...rejected] });
});

/** Kept copies stay in one folder of their own, so they are easy to find and replace. */
export const KEPT_FOLDER = "Kept from streaming";
const MAX_KEPT_BYTES = 200 * 1024 * 1024;

/** A name that is safe as one folder or file name. */
export function safeName(input: string, fallback: string): string {
  const name = input
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, 120)
    .trim();
  return name || fallback;
}

function keptRoot(): string {
  const root = loadConfig().LIBRARY_MUSIC_PATH?.trim();
  if (!root) throw new AppError("NOT_CONFIGURED", "The music folder is not set up", 503);
  return path.join(root, KEPT_FOLDER);
}

const keepQuery = z.object({
  artist: z.string().min(1).max(500),
  title: z.string().min(1).max(500),
  album: z.string().max(500).optional(),
  ext: z.enum(["opus", "m4a"]),
});

streamRoutes.post("/streams/keep", bodyLimit({ maxSize: MAX_KEPT_BYTES, onError: () => { throw new AppError("PAYLOAD_TOO_LARGE", "That song is too large to keep", 413); } }), async (c) => {
  const parsed = keepQuery.safeParse(c.req.query());
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", parsed.error.issues.map((issue) => issue.message).join("; "), 400);
  const { artist, title, album, ext } = parsed.data;
  const data = await c.req.arrayBuffer();
  if (data.byteLength < 10_000 || data.byteLength > MAX_KEPT_BYTES) throw new AppError("VALIDATION_ERROR", "That is not a song", 400);

  const root = keptRoot();
  const relative = path.join(safeName(artist, "Unknown artist"), safeName(album ?? "", "Singles"), `${safeName(title, "Untitled")}.${ext}`);
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  // Write aside first, so a scan never sees half a song.
  const part = `${target}.part`;
  try {
    await Bun.write(part, data);
    await rename(part, target);
  } finally {
    await rm(part, { force: true });
  }
  await navidrome.startScan().catch(() => {});
  return c.json({ path: relative, bytes: data.byteLength });
});

/** Undo for a kept copy. Nothing outside the folder for kept copies can be removed here. */
streamRoutes.delete("/streams/keep", async (c) => {
  const relative = c.req.query("path") ?? "";
  const root = keptRoot();
  const target = path.resolve(root, relative);
  if (!relative || !target.startsWith(root + path.sep) || !/\.(opus|m4a)$/.test(target)) throw new AppError("VALIDATION_ERROR", "Not a kept copy", 400);
  if (!(await stat(target).catch(() => null))?.isFile()) throw new AppError("NOT_FOUND", "That copy is already gone", 404);
  await rm(target);
  // Tidy the folders it leaves empty; rmdir refuses the others.
  for (let folder = path.dirname(target); folder !== root; folder = path.dirname(folder)) {
    if (!(await rmdir(folder).then(() => true, () => false))) break;
  }
  await navidrome.startScan().catch(() => {});
  return c.json({ removed: true });
});

/** Room on the disk that holds the music. */
streamRoutes.get("/disk", async (c) => {
  const root = loadConfig().LIBRARY_MUSIC_PATH?.trim();
  if (!root) throw new AppError("NOT_CONFIGURED", "The music folder is not set up", 503);
  const disk = await statfs(root);
  return c.json({ free_bytes: disk.bavail * disk.bsize, total_bytes: disk.blocks * disk.bsize });
});
