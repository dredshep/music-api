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
  open = { db, path };
  return db;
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
  if (search && ++kept % PRUNE_EVERY === 0) {
    copyDb().query("DELETE FROM answers WHERE search=1 AND saved_at < (SELECT saved_at FROM answers WHERE search=1 ORDER BY saved_at DESC LIMIT 1 OFFSET ?)").run(SEARCHES);
  }
}

export function keptAnswer<T>(path: string): T | null {
  const row = copyDb().query<{ body: Uint8Array<ArrayBuffer> }, [string]>("SELECT body FROM answers WHERE path=?").get(keyOf(path));
  return row ? (JSON.parse(Buffer.from(Bun.gunzipSync(row.body)).toString("utf8")) as T) : null;
}
/** When it was kept, or 0. */
export const keptAt = (path: string) => copyDb().query<{ saved_at: number }, [string]>("SELECT saved_at FROM answers WHERE path=?").get(keyOf(path))?.saved_at ?? 0;
