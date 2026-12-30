/**
 * Soulseek as a place to play one song from, next to YouTube and SoundCloud.
 *
 * Finding takes seconds, so it happens ahead of time and the best few people who share the song are remembered.
 * Fetching asks them one after another: whoever does not start sending soon is passed over.
 * The file goes to the player's cache, not into the library.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config";
import { getCache, setCache } from "../db/repositories/cache";
import { fold, judgeTrackFile, trackQueries, type MatchVerdict, type WantedTrack } from "../domain/version-match";
import { AppError } from "../middleware/errors";
import { log } from "../middleware/logging";
import type { SlskdSearchResponse } from "../types/upstream";
import * as slskd from "./slskd";
import { findStored, onDisk } from "./tidy-download";

export type StreamPeer = { username: string; filename: string; size: number; seconds: number | null; verdict: Exclude<MatchVerdict, "reject">; score: number };
export type SoulseekSong = { id: string; title: string; artist: string; seconds: number | null; verdict: StreamPeer["verdict"]; score: number; people: number };
type Known = { wanted: WantedTrack; peers: StreamPeer[]; at: number };

const PLAYABLE = /\.(mp3|flac|m4a|ogg|opus)$/i;
/** A whole album in one file, or a studio master, takes too long to wait for. */
const MAX_BYTES = 90 * 1024 * 1024;
const PEERS = 5;
const REMEMBER_MS = 30 * 24 * 60 * 60_000;
/** People come and go: after this long the search is done again before anybody is asked. */
const FRESH_MS = 6 * 60 * 60_000;
/** slskd runs two searches at a time. */
const LANES = 2;

export const timing = { pollMs: 400, startMs: 8_000, stalledMs: 8_000, fetchMs: 60_000, searchMs: 25_000 };
export const incomingFolder = () => process.env.STREAM_INCOMING_PATH?.trim() || "/stream-incoming";

export const soulseekId = (wanted: WantedTrack) =>
  createHash("sha1").update(`${fold(wanted.artist)}|${fold(wanted.title)}|${wanted.durationMs ? Math.round(wanted.durationMs / 10_000) : 0}`).digest("hex").slice(0, 16);
const cacheKey = (id: string) => `slsk-stream:v2:${id}`;
const extensionOf = (filename: string) => filename.match(PLAYABLE)?.[0].toLowerCase() ?? "";

/** The people to ask, best first: the right song, then somebody who can send now, then whoever is done soonest. */
export function rankPeers(responses: SlskdSearchResponse[], wanted: WantedTrack): StreamPeer[] {
  const rows = responses.flatMap((person) => person.files.flatMap((file) => {
    const extension = extensionOf(file.filename);
    if (!extension || file.size < 200_000 || file.size > MAX_BYTES) return [];
    const { verdict, score, reasons } = judgeTrackFile({ filename: file.filename, size: file.size, extension, lengthSeconds: file.length, bitRate: file.bitRate, bitDepth: file.bitDepth, sampleRate: file.sampleRate }, wanted);
    if (verdict === "reject" || reasons.includes("artist:not_in_path")) return [];
    const wait = file.size / Math.max(person.uploadSpeed, 50_000) + person.queueLength * 20;
    return [{ free: person.freeUploadSlots > 0, wait, peer: { username: person.username, filename: file.filename, size: file.size, seconds: file.length ?? null, verdict, score } satisfies StreamPeer }];
  }));
  rows.sort((a, b) => Number(b.peer.verdict === "sure") - Number(a.peer.verdict === "sure") || Number(b.free) - Number(a.free) || a.wait - b.wait);
  const people = new Set<string>();
  return rows.filter(({ peer }) => !people.has(peer.username) && people.add(peer.username)).slice(0, PEERS).map(({ peer }) => peer);
}

let busy = 0;
const line: Array<() => void> = [];
async function inLane<T>(work: () => Promise<T>): Promise<T> {
  if (busy >= LANES) await new Promise<void>((go) => line.push(go));
  else busy++;
  try { return await work(); } finally {
    const next = line.shift();
    if (next) next(); else busy--;
  }
}

/** A short search of its own. It is removed afterwards, so nobody takes it for a thorough one. */
async function search(wanted: WantedTrack): Promise<StreamPeer[]> {
  const query = trackQueries(wanted)[0];
  if (!query) return [];
  return inLane(async () => {
    const { id } = await slskd.startSearch(query, { searchTimeout: 4_000, responseLimit: 40, fileLimit: 1_500 });
    try {
      const until = Date.now() + timing.searchMs;
      while (!(await slskd.getSearch(id)).state?.includes("Completed")) {
        if (Date.now() > until) throw new AppError("SEARCH_FAILED", "Soulseek is still busy with other searches", 503, true);
        await Bun.sleep(timing.pollMs);
      }
      return rankPeers(await slskd.getSearchResponses(id), wanted);
    } finally {
      void slskd.deleteSearch(id).catch(() => undefined);
    }
  });
}

const finding = new Map<string, Promise<Known>>();
function find(wanted: WantedTrack, id: string, maxAgeMs: number): Promise<Known> {
  const known = getCache<Known>(cacheKey(id));
  if (known && Date.now() - known.at < maxAgeMs) return Promise.resolve(known);
  let job = finding.get(id);
  if (!job) {
    job = search(wanted).then((peers) => {
      const found = { wanted, peers, at: Date.now() };
      setCache(cacheKey(id), found, REMEMBER_MS);
      return found;
    }).finally(() => finding.delete(id));
    finding.set(id, job);
  }
  return job;
}

export async function findSoulseekSong(wanted: WantedTrack): Promise<SoulseekSong | null> {
  const id = soulseekId(wanted);
  const { peers } = await find(wanted, id, FRESH_MS);
  const best = peers[0];
  return best ? { id, title: wanted.title, artist: wanted.artist, seconds: best.seconds, verdict: best.verdict, score: best.score, people: peers.length } : null;
}

const transferOf = async (peer: StreamPeer) => (await slskd.getUserDownloads(peer.username))
  .filter((file) => file.filename === peer.filename)
  .sort((a, b) => (b.requestedAt ?? "").localeCompare(a.requestedAt ?? ""))[0];

/** Get the file from this person, or null when they do not send it in time. */
async function fetchFrom(peer: StreamPeer, id: string, until: number): Promise<number | null> {
  const root = loadConfig().LIBRARY_MUSIC_PATH?.trim();
  if (!root) throw new AppError("NOT_CONFIGURED", "The music folder is not set up", 503);
  const before = await transferOf(peer).catch(() => undefined);
  // The user is getting this very file for the library. That one is not ours to touch.
  if (before && !before.state.includes("Completed")) return null;
  const since = Date.now() - 2_000;
  await slskd.enqueueFiles(peer.username, [{ filename: peer.filename, size: peer.size }]);
  let [bytes, moved, ours] = [0, Date.now(), ""];
  try {
    for (;;) {
      await Bun.sleep(timing.pollMs);
      const file = await transferOf(peer);
      if (file && file.id !== before?.id) {
        ours = file.id;
        if (file.state.includes("Succeeded")) break;
        if (file.state.includes("Completed")) return null;
        if (file.bytesTransferred > bytes) [bytes, moved] = [file.bytesTransferred, Date.now()];
      }
      if (Date.now() - moved > (bytes ? timing.stalledMs : timing.startMs) || Date.now() > until) return null;
    }
    const parts = peer.filename.split(/[\\/]+/).filter((part) => part && part !== "." && part !== "..");
    const [folder, name] = [parts.at(-2) ?? "", parts.at(-1)!];
    // The state changes a moment before the file is in its place.
    for (let look = 0; look < 15; look++) {
      for (const place of new Set([path.join(root, onDisk(folder)), path.join(root, folder)])) {
        const stored = await findStored(place, name, peer.size, since);
        if (!stored) continue;
        const target = path.join(incomingFolder(), `${id}${extensionOf(peer.filename)}`);
        await mkdir(incomingFolder(), { recursive: true });
        // Write aside first, so the player never sees half a song.
        await copyFile(stored.file, `${target}.part`);
        await rename(`${target}.part`, target);
        await rm(stored.file);
        // Only an empty folder goes; rmdir refuses the others.
        if (place !== root) await rmdir(place).catch(() => undefined);
        return peer.size;
      }
      await Bun.sleep(200);
    }
    log("warn", "soulseek_stream_file_missing", { id });
    return null;
  } finally {
    if (ours) await slskd.removeTransfer(peer.username, ours).catch(() => undefined);
  }
}

const fetching = new Map<string, Promise<{ bytes: number }>>();
/** Puts the song where the player looks for it. */
export function fetchSoulseekSong(id: string): Promise<{ bytes: number }> {
  let job = fetching.get(id);
  if (!job) {
    job = (async () => {
      const known = getCache<Known>(cacheKey(id));
      if (!known) throw new AppError("NOT_FOUND", "This song has to be looked for first", 404);
      const until = Date.now() + timing.fetchMs;
      const asked = new Set<string>();
      for (const maxAge of [FRESH_MS, 60_000]) {
        const { peers } = await find(known.wanted, id, maxAge);
        for (const peer of peers) {
          if (asked.has(peer.username) || Date.now() > until) continue;
          asked.add(peer.username);
          const started = Date.now();
          const bytes = await fetchFrom(peer, id, until).catch((error) => {
            log("warn", "soulseek_stream_peer_failed", { id, error: error instanceof Error ? error.message : String(error) });
            return null;
          });
          log("info", "soulseek_stream_fetch", { id, ok: bytes !== null, bytes, ms: Date.now() - started });
          if (bytes !== null) return { bytes };
        }
      }
      throw new AppError("PEER_OFFLINE", "Nobody on Soulseek is sending this song right now", 503, true);
    })().finally(() => fetching.delete(id));
    fetching.set(id, job);
  }
  return job;
}
