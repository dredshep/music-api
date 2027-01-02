/**
 * A lasting copy of what Deezer's catalogue says. Deezer may close its open door from
 * January 2027 on. Every good answer is kept here, in a database of its own, and is
 * used again when Deezer does not answer. See `catalogue-round.ts` for how the user's
 * artists get in without anybody opening their pages.
 */
import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { getConfig } from "../config";

/** Questions about songs by name come by the thousand, so only the latest stay. */
const SEARCHES = 40_000;
const PRUNE_EVERY = 500;

let open: { db: Database; path: string } | null = null;
let kept = 0;
export function copyDb(): Database {
  const main = getConfig().DATABASE_PATH;
  const path = main === ":memory:" ? main : join(dirname(main), "catalogue-copy.sqlite");
  if (open?.path === path) return open.db;
  const db = new Database(path, { create: true });
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS answers (path TEXT PRIMARY KEY, search INTEGER NOT NULL, body BLOB NOT NULL, saved_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS answers_searches ON answers (saved_at) WHERE search=1;
    CREATE TABLE IF NOT EXISTS artists_wanted (key TEXT PRIMARY KEY, name TEXT NOT NULL, catalogue_id TEXT, rank INTEGER NOT NULL, done_at INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS albums_wanted (id TEXT PRIMARY KEY, rank INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0) STRICT;
  `);
  db.exec("CREATE TABLE IF NOT EXISTS names (kind TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL, artist TEXT NOT NULL, PRIMARY KEY (kind, id)) STRICT, WITHOUT ROWID");
  open = { db, path };
  // The answers from before the names were kept apart.
  if (!db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version) {
    db.transaction(() => { for (const row of db.query<{ path: string; body: Uint8Array<ArrayBuffer> }, []>("SELECT path, body FROM answers").iterate()) keepNames(row.path, read(row.body)); })();
    db.exec("PRAGMA user_version=1");
  }
  return db;
}

const read = (body: Uint8Array<ArrayBuffer>): unknown => JSON.parse(Buffer.from(Bun.gunzipSync(body)).toString("utf8"));

/** Deezer's numbers say nothing to anybody else. With the names, the same artist or album can be found somewhere else. */
function keepNames(path: string, answer: unknown): void {
  const put = copyDb().query("INSERT OR IGNORE INTO names (kind, id, name, artist) VALUES (?, ?, ?, ?)");
  type Thing = { id?: number; type?: string; name?: string; title?: string; artist?: Thing; album?: Thing; data?: Thing[]; tracks?: { data?: Thing[] } };
  const owner = /^\/artist\/(\d+)\/albums/.exec(path)?.[1];
  const see = (thing: Thing | undefined, by?: string) => {
    if (!thing) return;
    // Their page may come in after their albums, so for now a number will do.
    const artist = thing.artist?.name ?? by ?? (owner && `#${owner}`);
    if (thing.type === "artist" && thing.id && thing.name) put.run("artist", thing.id, thing.name, "");
    if (thing.type === "album" && thing.id && thing.title && artist) put.run("album", thing.id, thing.title, artist);
    see(thing.artist);
    see(thing.album, artist);
    for (const one of thing.data ?? thing.tracks?.data ?? []) see(one);
  };
  see(answer as Thing);
}
/** What one of Deezer's numbers stands for. */
export function knownAs(kind: "artist" | "album", id: string): { name: string; artist: string } | null {
  const row = copyDb().query<{ name: string; artist: string }, [string, number]>("SELECT name, artist FROM names WHERE kind=? AND id=?").get(kind, Number(id));
  if (!row?.artist.startsWith("#")) return row ?? null;
  const artist = knownAs("artist", row.artist.slice(1));
  return artist && { name: row.name, artist: artist.name };
}

const keyOf = (path: string) => path.toLowerCase();
/** Of no use to anybody: links that run out, and lists of countries. */
const DROPPED = new Set(["preview", "available_countries", "tracklist", "share", "track_token"]);

/** An answer without anything in it. A door that closes may well say this to everybody. */
export function isHollow(answer: unknown): boolean {
  if (!answer || typeof answer !== "object") return true;
  const { id, data } = answer as { id?: unknown; data?: unknown };
  return Array.isArray(data) ? data.length === 0 : id === undefined || id === null;
}

export function keep(path: string, answer: unknown): void {
  if (isHollow(answer)) return;
  const body = Bun.gzipSync(Buffer.from(JSON.stringify(answer, (key, value) => (DROPPED.has(key) ? undefined : value))));
  const search = /^\/search(\/album)?\?/.test(path) ? 1 : 0;
  copyDb().query("INSERT OR REPLACE INTO answers (path, search, body, saved_at) VALUES (?, ?, ?, ?)").run(keyOf(path), search, body, Date.now());
  copyDb().transaction(() => keepNames(path, answer))();
  if (search && ++kept % PRUNE_EVERY === 0) {
    copyDb().query("DELETE FROM answers WHERE search=1 AND saved_at < (SELECT saved_at FROM answers WHERE search=1 ORDER BY saved_at DESC LIMIT 1 OFFSET ?)").run(SEARCHES);
  }
}

export function keptAnswer<T>(path: string): T | null {
  const row = copyDb().query<{ body: Uint8Array<ArrayBuffer> }, [string]>("SELECT body FROM answers WHERE path=?").get(keyOf(path));
  return row ? (read(row.body) as T) : null;
}
/** When it was kept, or 0. */
export const keptAt = (path: string) => copyDb().query<{ saved_at: number }, [string]>("SELECT saved_at FROM answers WHERE path=?").get(keyOf(path))?.saved_at ?? 0;
