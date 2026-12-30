/**
 * Soulseek keeps only the last folder of somebody's path. An album from ".../Tori Amos/To Venus and Back/CD 01"
 * lands in "CD 01", together with every other first disc, and they all share one cover.
 *
 * When a download is complete, files in such a folder move to one that says what they are.
 * Folder names come from strangers: every part is cleaned, and nothing is ever overwritten.
 */
import { lstat, mkdir, readdir, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config";
import { getJobFiles } from "../db/repositories/job-files";
import { getJob } from "../db/repositories/jobs";
import { safeName } from "../domain/safe-name";
import { log } from "../middleware/logging";

/** Words that say how music is stored, not what it is. */
const EMPTY_WORDS = new Set(("cd cds disc discs disk disks disque vinyl lp side sides digital media web dl album albums single singles ep eps "
  + "flac mp3 m4a aac ogg opus wav ape alac wv lossless lossy hires hi res bit bits khz hz kbps kbs cbr vbr v0 v2 "
  + "music musik musica música audio songs tracks track downloads download complete completed shared share soulseek slsk files new other misc various artists va "
  + "cover covers scans artwork art bonus extra extras deluxe edition remastered remaster original "
  + "greatest hits best of the very live demo demos rarities remixes b sides unplugged discography studio").split(" "));

const words = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** "CD1", "Disc 02", "12 Vinyl 01", "FLAC [24-96]", "Greatest Hits": many albums could have a folder like this. */
export function saysNothing(folder: string): boolean {
  return words(folder).every((word) => EMPTY_WORDS.has(word) || /^\d+$/.test(word) || /^(cd|disc|disk|lp|side|vol)\d{1,2}$/.test(word) || /^\d+(bits?|khz|kbps|k|cd|lp)$/.test(word) || /^[a-d]$/.test(word));
}

/** Where a file belongs, or null when its folder already says enough. */
export function betterFolder(remoteFilename: string, artist: string, title: string): string[] | null {
  const parts = remoteFilename.split(/[\\/]+/).filter((part) => part && part !== "." && part !== "..");
  const folders = parts.slice(0, -1);
  const last = folders.at(-1);
  if (!last || !saysNothing(last)) return null;
  const telling = (text: string) => new Set(words(text).filter((word) => word.length > 2 && !EMPTY_WORDS.has(word)));
  // The artist's folder or one that names the artist is best; the album alone will do.
  for (const known of [telling(artist), telling(title)]) {
    for (let i = folders.length - 2; i >= Math.max(0, folders.length - 5); i--) {
      if (words(folders[i]!).some((word) => known.has(word))) return folders.slice(i).map((part) => safeName(part, "_"));
    }
  }
  const album = safeName(title, "Unknown album");
  return [safeName(artist, "Unknown artist"), album, ...(words(last).join() === words(title).join() ? [] : [safeName(last, "_")])];
}

export const onDisk = (name: string) => name.replace(/[:*?"<>|]/g, "_");
const lookAt = (file: string) => lstat(file).catch(() => null);

type Found = { file: string; name: string };
/** The file as Soulseek stored it, and the name it should have. A taken name gets a long number at the end. */
export async function findStored(folder: string, name: string, size: number | null, since: number): Promise<Found | null> {
  const fits = async (entry: string) => {
    const stat = await lookAt(path.join(folder, entry));
    return Boolean(stat?.isFile() && stat.ctimeMs >= since && (size === null || stat.size === size));
  };
  for (const stored of new Set([name, onDisk(name)])) if (await fits(stored)) return { file: path.join(folder, stored), name: stored };
  const { name: stem, ext } = path.parse(onDisk(name));
  for (const entry of await readdir(folder).catch(() => [])) {
    if (entry.startsWith(stem) && entry.endsWith(ext) && /^_\d{10,}$/.test(entry.slice(stem.length, entry.length - ext.length)) && await fits(entry)) return { file: path.join(folder, entry), name: `${stem}${ext}` };
  }
  return null;
}

/** Moves the files of a finished download. Returns how many moved. */
export async function tidyDownload(jobId: string): Promise<number> {
  const root = loadConfig().LIBRARY_MUSIC_PATH?.trim();
  const job = getJob(jobId);
  if (!root || !job || job.status !== "completed" || !job.artist) return 0;
  const since = Date.parse(job.created_at) - 60_000;
  const emptied = new Set<string>();
  let moved = 0;
  for (const file of getJobFiles(jobId)) {
    const target = betterFolder(file.remote_filename, job.artist, job.release_title ?? "");
    if (!target) continue;
    const parts = file.remote_filename.split(/[\\/]+/).filter((part) => part && part !== "." && part !== "..");
    const [folder, name] = [parts.at(-2)!, parts.at(-1)!];
    const found = await findStored(path.join(root, onDisk(folder)), name, file.size, since) ?? await findStored(path.join(root, folder), name, file.size, since);
    if (!found) continue;
    const from = found.file;
    const to = path.resolve(root, ...target, found.name);
    if (!to.startsWith(root + path.sep) || to === from || await lookAt(to)) continue;
    await mkdir(path.dirname(to), { recursive: true });
    await rename(from, to);
    emptied.add(path.dirname(from));
    moved++;
  }
  // Only an empty folder goes; rmdir refuses the others.
  for (const folder of emptied) await rmdir(folder).catch(() => undefined);
  if (moved) log("info", "download_tidied", { job_id: jobId, files_moved: moved });
  return moved;
}
