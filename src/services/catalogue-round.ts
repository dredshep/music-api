/**
 * Brings the user's artists into the copy of the catalogue: first everybody's page, then
 * all their albums. Deezer allows 50 questions in 5 seconds; this takes less than half,
 * so that somebody who is using the app does not notice.
 */
import { AppError } from "../middleware/errors";
import { log } from "../middleware/logging";
import { copyDb, isHollow, keptAnswer, keptAt } from "./catalogue-copy";
import { albumPath, artistPaths, artistSearchPath, bestKnown, deezer, deezerIsDown, freshFromDeezer, nameKey, type ArtistSearch } from "./music-graph";

const DAY = 24 * 60 * 60 * 1000;
/** Pages change when there is new music. Albums do not. */
const PAGE_AGAIN_MS = 30 * DAY;
const GAP_MS = 250;
const IDLE_MS = 30_000;
const FIRST_REST_MS = 60_000;
const LONGEST_REST_MS = 60 * 60_000;
const TRIES = 4;
/** Singles come after everybody's albums. */
const SINGLES = 1_000_000;

export type Wanted = { name: string; id?: string | null };

/** The user's artists, the most important first. */
export function wantArtists(artists: Wanted[]): number {
  const db = copyDb();
  const put = db.query(`INSERT INTO artists_wanted (key, name, catalogue_id, rank) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET
    done_at=CASE WHEN excluded.catalogue_id IS NOT NULL AND excluded.catalogue_id IS NOT catalogue_id THEN 0 ELSE done_at END,
    name=excluded.name, catalogue_id=COALESCE(excluded.catalogue_id, catalogue_id), rank=excluded.rank, tries=0`);
  let count = 0;
  db.transaction(() => { artists.forEach(({ name, id }, rank) => { const key = nameKey(name); if (key) { put.run(key, name, id ?? null, rank); count += 1; } }); db.query("UPDATE albums_wanted SET tries=0").run(); })();
  return count;
}

export type CopyState = { artists: number; artistsDone: number; albums: number; albumsLeft: number; savedAt: number | null; /** Deezer does not answer, and the copy and TIDAL stand in. */ down: boolean };
export function copyState(): CopyState {
  const one = (sql: string) => copyDb().query<{ n: number | null }, []>(sql).get()?.n ?? 0;
  return {
    artists: one("SELECT COUNT(*) n FROM artists_wanted"), artistsDone: one("SELECT COUNT(*) n FROM artists_wanted WHERE done_at>0"),
    albums: one("SELECT COUNT(*) n FROM answers WHERE path LIKE '/album/%'"), albumsLeft: one("SELECT COUNT(*) n FROM albums_wanted WHERE tries<" + TRIES),
    savedAt: one("SELECT MAX(saved_at) n FROM answers") || null,
    down: deezerIsDown(),
  };
}

/** What is in the copy and still good is not asked again. Null: Deezer has nothing there. */
async function bring<T>(path: string, againMs: number): Promise<T | null> {
  const at = keptAt(path);
  if (at && Date.now() - at < againMs) return keptAnswer<T>(path);
  try {
    const answer = await freshFromDeezer<T>(path);
    return isHollow(answer) ? null : answer;
  } catch (error) {
    if (error instanceof AppError && error.code === "CATALOG_NOTHING") return null;
    throw error;
  } finally {
    await Bun.sleep(gap.ms);
  }
}
/** For tests. */
export const gap = { ms: GAP_MS };

async function bringArtist({ name, catalogue_id, rank }: { name: string; catalogue_id: string | null; rank: number }) {
  const found = await bring<ArtistSearch>(artistSearchPath(name), PAGE_AGAIN_MS);
  // A name can lead to one artist while the user means another: both pages are used.
  const ids = new Set([catalogue_id, found && bestKnown(name, found)?.id].filter((id): id is string => Boolean(id)));
  const want = copyDb().query("INSERT OR IGNORE INTO albums_wanted (id, rank) VALUES (?, ?)");
  for (const id of ids) {
    const paths = artistPaths(id);
    await bring(paths.artist, PAGE_AGAIN_MS);
    await bring(paths.top, PAGE_AGAIN_MS);
    await bring(paths.related, PAGE_AGAIN_MS);
    const albums = await bring<{ data?: Array<{ id: number; record_type?: string }> }>(paths.albums, PAGE_AGAIN_MS);
    for (const album of albums?.data ?? []) if (!keptAt(albumPath(String(album.id)))) want.run(String(album.id), rank + (album.record_type === "single" ? SINGLES : 0));
  }
}

/** One artist or one album. False: nothing left to do. An error: Deezer does not answer. */
export async function copyStep(now = Date.now()): Promise<boolean> {
  const db = copyDb();
  const artist = db.query<{ key: string; name: string; catalogue_id: string | null; rank: number }, [number, number]>("SELECT * FROM artists_wanted WHERE done_at<? AND tries<? ORDER BY done_at>0, rank LIMIT 1").get(now - PAGE_AGAIN_MS, TRIES);
  if (artist) {
    try { await bringArtist(artist); } catch (error) { db.query("UPDATE artists_wanted SET tries=tries+1 WHERE key=?").run(artist.key); throw error; }
    db.query("UPDATE artists_wanted SET done_at=?, tries=0 WHERE key=?").run(now, artist.key);
    return true;
  }
  const album = db.query<{ id: string }, [number]>("SELECT id FROM albums_wanted WHERE tries<? ORDER BY rank LIMIT 1").get(TRIES);
  if (!album) return false;
  try { await bring(albumPath(album.id), Infinity); } catch (error) { db.query("UPDATE albums_wanted SET tries=tries+1 WHERE id=?").run(album.id); throw error; }
  db.query("DELETE FROM albums_wanted WHERE id=?").run(album.id);
  return true;
}

let started = false;
export function startCatalogueRound(): void {
  if (started) return;
  started = true;
  let refusals = 0;
  const run = async () => {
    let wait = 0;
    try {
      if (deezer.restUntil > Date.now()) wait = deezer.restUntil - Date.now();
      else { if (!(await copyStep())) wait = IDLE_MS; refusals = 0; }
    } catch (error) {
      wait = Math.min(FIRST_REST_MS * 2 ** refusals++, LONGEST_REST_MS);
      log("warn", "catalogue_copy_later", { wait_ms: wait, error: error instanceof Error ? error.message : String(error) });
    }
    setTimeout(() => void run(), wait);
  };
  setTimeout(() => void run(), 20_000);
}
