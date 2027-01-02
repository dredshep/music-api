/**
 * Who goes with an artist, from TIDAL's official catalogue. It knows this for many
 * small artists that have too few listeners elsewhere. Needs the keys of a free
 * developer app; without them it has nothing to say.
 */
import { getConfig } from "../config";
import { parseTitle } from "../domain/version-match";
import { AppError } from "../middleware/errors";
import { findCatalogArtist, nameKey, recordTitles, remember } from "./music-graph";

const API = "https://openapi.tidal.com/v2";
const DAY = 24 * 60 * 60 * 1000;
const COUNTRY = "ES";

type Row = { id: string; type: string; attributes?: { name?: string; title?: string }; relationships?: { albums?: { data?: Array<{ id: string }> } } };
type Answer = { data?: unknown; included?: Row[] };
export type TidalArtist = { id: string; albums: string[] };

/** Questions straight after each other are refused after about ten. Two in a second are fine (tried 2027-01-02). */
export const pace = { gapMs: 500, secondMs: 1000 };
const state = { token: "", tokenUntil: 0, pausedUntil: 0, nextAsk: 0 };
/** For tests. */
export const forget = () => Object.assign(state, { token: "", tokenUntil: 0, pausedUntil: 0, nextAsk: 0 });
const unavailable = (why: string) => new AppError("CATALOG_UNAVAILABLE", `TIDAL ${why}`, 502, true);

async function tokenOf(): Promise<string> {
  if (state.token && state.tokenUntil > Date.now()) return state.token;
  const { TIDAL_CLIENT_ID: id, TIDAL_CLIENT_SECRET: secret } = getConfig();
  const response = await fetch("https://auth.tidal.com/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${id}:${secret}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!response.ok || !data?.access_token) throw unavailable(`refused the login (${response.status})`);
  state.token = data.access_token;
  state.tokenUntil = Date.now() + Math.max(60, (data.expires_in ?? 3600) - 300) * 1000;
  return state.token;
}

let last: Promise<unknown> = Promise.resolve();
/** One question at a time. */
function ask(path: string, values: Record<string, string>): Promise<Answer> {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      if (state.pausedUntil > Date.now()) throw unavailable("asked for some rest");
      await Bun.sleep(Math.max(0, state.nextAsk - Date.now()));
      state.nextAsk = Date.now() + pace.gapMs;
      const response = await fetch(`${API}${path}?${new URLSearchParams({ countryCode: COUNTRY, ...values })}`, {
        headers: { Authorization: `Bearer ${await tokenOf()}`, Accept: "application/vnd.api+json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return (await response.json()) as Answer;
      if (response.status === 404) return {};
      if (response.status === 401 && attempt === 0) { state.token = ""; continue; }
      if (response.status === 429) {
        const rest = Math.min(600, Math.max(1, Number(response.headers.get("retry-after")) || 3));
        if (rest <= 5 && attempt < 2) { await Bun.sleep(rest * pace.secondMs); continue; }
        state.pausedUntil = Date.now() + Math.max(30, rest) * 1000;
      }
      throw unavailable(`returned ${response.status}`);
    }
  };
  const turn = last.then(run, run);
  last = turn.catch(() => undefined);
  return turn;
}

const flat = (title: string) => nameKey(parseTitle(title).core) || nameKey(title);

/** Everybody with exactly this name, and what they made. */
const artistsCalled = (name: string) => remember(`tidal-called:${nameKey(name)}`, 30 * DAY, async (): Promise<TidalArtist[]> => {
  const found = await ask("/searchResults", { "filter[query]": name, include: "artists" });
  const same = (found.included ?? []).filter((row) => row.type === "artists" && nameKey(row.attributes?.name ?? "") === nameKey(name)).slice(0, 4);
  const out: TidalArtist[] = [];
  for (const { id } of same) {
    const made = await ask(`/artists/${encodeURIComponent(id)}/relationships/albums`, { include: "albums" });
    out.push({ id, albums: (made.included ?? []).flatMap((row) => (row.type === "albums" && row.attributes?.title ? [row.attributes.title] : [])) });
  }
  return out;
}, (rows) => rows.length === 0);

/**
 * The one who made these records. TIDAL also puts several artists of one name together, and then
 * the neighbours are those of the best known one. So most of what it lists has to be theirs.
 */
export function theOne(artists: TidalArtist[], titles: string[]): TidalArtist | null {
  const theirs = new Set(titles.map(flat).filter(Boolean));
  const scored = artists.map((artist) => {
    const albums = [...new Set(artist.albums.map(flat).filter(Boolean))];
    return { artist, shared: albums.filter((title) => theirs.has(title)).length, all: albums.length };
  }).filter(({ shared, all }) => shared > 0 && shared * 2 >= all);
  return scored.sort((a, b) => b.shared - a.shared)[0]?.artist ?? null;
}

/** The app finds an artist by name, and "Fresh" is a rapper before it is a punk band. */
async function nameLeadsTo(name: string, neighbour: TidalArtist): Promise<boolean> {
  try {
    const found = await findCatalogArtist(name);
    return Boolean(found && theOne([neighbour], await recordTitles(found.id)));
  } catch {
    return true; // Nobody can tell right now.
  }
}

/** Names of artists that go with the one of this name who made these records, closest first. */
export async function similarTo(name: string, titles: string[]): Promise<string[]> {
  const { TIDAL_CLIENT_ID, TIDAL_CLIENT_SECRET } = getConfig();
  if (!TIDAL_CLIENT_ID || !TIDAL_CLIENT_SECRET || !nameKey(name)) return [];
  const artist = theOne(await artistsCalled(name), titles);
  if (!artist) return [];
  const near = await remember(`tidal-near:${artist.id}`, 30 * DAY, async () => {
    const answer = await ask(`/artists/${encodeURIComponent(artist.id)}/relationships/similarArtists`, { include: "similarArtists,similarArtists.albums" });
    const rows = new Map((answer.included ?? []).map((row) => [`${row.type}:${row.id}`, row]));
    // `data` has the order, `included` has the names.
    return (Array.isArray(answer.data) ? (answer.data as Row[]) : []).flatMap(({ id }) => {
      const row = rows.get(`artists:${id}`);
      const called = row?.attributes?.name;
      if (!called || nameKey(called) === nameKey(name)) return [];
      return [{ id, name: called, albums: (row.relationships?.albums?.data ?? []).flatMap((album) => rows.get(`albums:${album.id}`)?.attributes?.title ?? []) }];
    });
  }, (rows) => rows.length === 0);
  const right = await Promise.all(near.map((one) => nameLeadsTo(one.name, one)));
  return [...new Set(near.filter((_, at) => right[at]).map((one) => one.name))];
}
