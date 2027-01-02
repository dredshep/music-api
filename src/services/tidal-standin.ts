/**
 * TIDAL in the place of Deezer, for when Deezer does not answer and the copy does not know.
 * It gets Deezer's questions and answers them in Deezer's own form, so nobody else has to
 * know who it was. TIDAL's numbers are moved up to where Deezer has none, and such a number
 * leads to TIDAL from then on, also when Deezer is back.
 */
import { nameKey } from "../domain/normalization";
import { parseTitle, primaryArtist } from "../domain/version-match";
import { ask, hasKeys, type Answer, type Ref, type Row } from "./tidal-ask";

const FIRST = 9_000_000_000_000;
const COVER_PX = 320;
const ALBUM_PAGES = 5;
const DAY = 24 * 60 * 60 * 1000;

export const toOurs = (id: string) => FIRST + Number(id);
/** The number at TIDAL, or null when it is one of Deezer's. */
export const toTidal = (id: string) => (Number(id) >= FIRST ? String(Number(id) - FIRST) : null);

type DzArtist = { id: number; name: string; picture_medium?: string; nb_fan: number; type: "artist" };
type DzAlbum = { id: number; title: string; cover_medium?: string; artist?: DzArtist; contributors?: DzArtist[]; nb_tracks?: number; record_type?: string; release_date?: string; label?: string; tracks?: { data: DzTrack[] }; type: "album" };
type DzTrack = { id: number; title: string; duration: number; explicit_lyrics: boolean; isrc?: string; artist: DzArtist; album?: DzAlbum; type: "track" };

/** TIDAL counts fewer people. Measured on 60 artists from 85 to 12 million fans (2027-01-02): the two go together closely. */
export const fansFrom = (followers: number) => Math.round(0.464 * Math.max(0, followers) ** 1.219);

const list = (refs: Ref | Ref[] | null | undefined): Ref[] => (Array.isArray(refs) ? refs : refs ? [refs] : []);
/** Everything in an answer, and how its parts hang together. */
function reader({ data, included = [] }: Answer) {
  const rows = new Map((list(data as Ref | Ref[]) as Row[]).map((row) => [`${row.type}:${row.id}`, row] as const));
  for (const row of included) rows.set(`${row.type}:${row.id}`, row);
  const linked = (row: Row, name: string) => list(row.relationships?.[name]?.data).flatMap((ref) => rows.get(`${ref.type}:${ref.id}`) ?? []);
  const picture = (row: Row, name: string) => {
    const files = linked(row, name)[0]?.attributes?.files ?? [];
    return (files.find((file) => file.meta?.width === COVER_PX) ?? files[0])?.href;
  };
  const artist = (row: Row): DzArtist => ({ id: toOurs(row.id), name: row.attributes?.name ?? "", picture_medium: picture(row, "profileArt"), nb_fan: fansFrom(row.attributes?.numberOfFollowers ?? 0), type: "artist" });
  const called = (title = "", version?: string | null) => (version && !title.toLowerCase().includes(version.toLowerCase()) ? `${title} (${version})` : title);
  const album = (row: Row, by?: DzArtist): DzAlbum => {
    const people = linked(row, "artists").map(artist);
    const text = row.attributes ?? {};
    return {
      id: toOurs(row.id), title: called(text.title, text.version), cover_medium: picture(row, "coverArt"), artist: people[0] ?? by, ...(people.length ? { contributors: people } : {}),
      nb_tracks: text.numberOfTrackItems, record_type: text.albumType?.toLowerCase(), release_date: text.releaseDate, label: text.copyright?.text?.replace(/^(?:[℗©]|\([pc]\)|\d{4}|[\s,-])+/i, "").trim(), type: "album",
    };
  };
  const track = (row: Row, by?: DzArtist): DzTrack | null => {
    const own = linked(row, "artists").map(artist)[0] ?? by;
    const on = linked(row, "albums")[0];
    const time = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(row.attributes?.duration ?? "");
    if (!own?.name) return null;
    return {
      id: toOurs(row.id), title: called(row.attributes?.title, row.attributes?.version), duration: time ? Number(time[1] ?? 0) * 3600 + Number(time[2] ?? 0) * 60 + Number(time[3] ?? 0) : 0,
      explicit_lyrics: Boolean(row.attributes?.explicit), isrc: row.attributes?.isrc, artist: own, ...(on ? { album: album(on, own) } : {}), type: "track",
    };
  };
  const all = (refs: Ref | Ref[] | null | undefined, type: string) => list(refs).flatMap((ref) => (ref.type === type ? rows.get(`${type}:${ref.id}`) ?? [] : []));
  return { linked, artist, album, track, all };
}
const some = <T>(rows: Array<T | null>) => rows.filter((row): row is T => row !== null);

/** The rest of a list that did not fit into the first answer. */
async function restOf(path: string, include: string, next: string | undefined, most: number): Promise<Answer[]> {
  const out: Answer[] = [];
  for (let link = next; link && out.length < most; ) {
    const cursor = new URL(link, "https://tidal.invalid").searchParams.get("page[cursor]");
    if (!cursor) break;
    const answer = await ask(path, { include, "page[cursor]": cursor });
    out.push(answer);
    link = answer.links?.next;
  }
  return out;
}

type Found = { artists: DzArtist[]; albums: DzAlbum[]; tracks: DzTrack[] };
const recent = new Map<string, { at: number; found: Promise<Found> }>();
/** For tests. */
export const forgetSearches = () => { recent.clear(); people.clear(); };
/** One question brings songs, albums and artists, and the app often asks for all three in turn. */
function search(text: string): Promise<Found> {
  const key = text.toLowerCase();
  const known = recent.get(key);
  if (known && Date.now() - known.at < 10 * 60_000) return known.found;
  const found = ask("/searchResults", { "filter[query]": text, include: "tracks,tracks.artists,tracks.albums,tracks.albums.coverArt,albums,albums.artists,albums.coverArt,artists,artists.profileArt" }).then((answer) => {
    const read = reader(answer);
    const of = (name: string) => read.all(list(answer.data as Ref | Ref[]).flatMap((row) => list((row as Row).relationships?.[name]?.data)), name);
    return { artists: of("artists").map(read.artist), albums: of("albums").map((row) => read.album(row)), tracks: some(of("tracks").map((row) => read.track(row))) };
  });
  if (recent.size > 500) recent.clear();
  recent.set(key, { at: Date.now(), found });
  found.catch(() => recent.delete(key));
  return found;
}

const MINUTE = 60_000;
const people = new Map<string, { at: number; answer: Promise<Answer> }>();
/** Who it is, who goes with them and their first records come with one question, and a page asks for these one by one. */
function person(id: string): Promise<Answer> {
  const known = people.get(id);
  if (known && Date.now() - known.at < MINUTE) return known.answer;
  const answer = ask(`/artists/${id}`, { include: "profileArt,similarArtists,similarArtists.profileArt,albums,albums.coverArt,albums.artists" });
  if (people.size > 50) people.clear();
  people.set(id, { at: Date.now(), answer });
  answer.catch(() => people.delete(id));
  return answer;
}

async function albumsOf(id: string, more = ALBUM_PAGES - 1): Promise<DzAlbum[]> {
  const first = await person(id);
  const own = (first.data as Row | undefined)?.relationships?.albums;
  const rest = await restOf(`/artists/${id}/relationships/albums`, "albums,albums.coverArt,albums.artists", own?.links?.next, more);
  const found = [{ ...first, data: own?.data ?? [] } as Answer, ...rest].flatMap((answer) => { const read = reader(answer); return read.all(answer.data, "albums").map((row) => read.album(row)); });
  // TIDAL has some records twice, for different countries or qualities.
  return [...new Map(found.map((album) => [`${nameKey(album.title)}|${album.record_type}|${album.nb_tracks}`, album] as const).reverse()).values()].reverse();
}

async function artistPart(id: string, part: string | undefined): Promise<unknown> {
  if (part === "albums") return { data: await albumsOf(id) };
  if (part === "top") {
    const answer = await ask(`/artists/${id}/relationships/tracks`, { collapseBy: "FINGERPRINT", include: "tracks,tracks.artists,tracks.albums,tracks.albums.coverArt" });
    const read = reader(answer);
    const songs = some(read.all(answer.data, "tracks").map((row) => read.track(row)));
    return { data: [...new Map(songs.map((song) => [nameKey(song.title), song] as const).reverse()).values()].reverse() };
  }
  const answer = await person(id);
  const row = answer.data as Row | undefined;
  const read = reader(answer);
  if (part === "related") return { data: read.all(row?.relationships?.similarArtists?.data, "artists").map(read.artist) };
  return row ? read.artist(row) : null;
}

async function wholeAlbum(id: string): Promise<DzAlbum | null> {
  const first = await ask(`/albums/${id}`, { include: "artists,coverArt,items,items.artists" });
  const row = first.data as Row | undefined;
  if (!row) return null;
  const album = reader(first).album(row);
  const items = row.relationships?.items;
  const rest = await restOf(`/albums/${id}/relationships/items`, "items,items.artists", items?.links?.next, 10);
  const songs = [{ ...first, data: items?.data ?? [] } as Answer, ...rest].flatMap((answer) => { const read = reader(answer); return some(read.all(answer.data, "tracks").map((song) => read.track(song, album.artist))); });
  return { ...album, nb_tracks: songs.length || album.nb_tracks, tracks: { data: songs } };
}

/** What Deezer's number stood for, if anybody ever saw it. */
export type Known = (kind: "artist" | "album", id: string) => { name: string; artist: string } | null;

const sameName = (a: string, b: string) => nameKey(primaryArtist(a)) === nameKey(primaryArtist(b));
async function numberOf(kind: "artist" | "album", id: string, known: Known): Promise<string | null> {
  const own = toTidal(id);
  if (own) return own;
  const what = known(kind, id);
  if (!what) return null;
  if (kind === "artist") {
    const same = (await search(what.name)).artists.filter((row) => sameName(row.name, what.name)).sort((a, b) => b.nb_fan - a.nb_fan)[0];
    return same ? toTidal(String(same.id)) : null;
  }
  const core = (title: string) => nameKey(parseTitle(title).core);
  const same = (await search(`${what.artist} ${what.name}`)).albums.filter((row) => sameName(row.artist?.name ?? "", what.artist) && core(row.title) === core(what.name));
  const best = same.find((row) => nameKey(row.title) === nameKey(what.name)) ?? same[0];
  return best ? toTidal(String(best.id)) : null;
}

/** Deezer's question, answered by TIDAL. Null: TIDAL cannot tell, or has nothing there. */
export async function answerFor(path: string, known: Known): Promise<unknown> {
  if (!hasKeys()) return null;
  const asked = /^\/search(?:\/(album|artist))?\?(.+)$/.exec(path);
  if (asked) {
    const values = new URLSearchParams(asked[2]);
    // artist:"Koto" album:"Masterpieces" is a question only Deezer understands.
    const text = (values.get("q") ?? "").replace(/\b(?:artist|album|track):"/g, " ").replace(/"/g, " ").replace(/\s+/g, " ").trim();
    if (!text) return null;
    const found = await search(text);
    const rows: unknown[] = asked[1] === "album" ? found.albums : asked[1] === "artist" ? found.artists : found.tracks;
    return { data: rows.slice(0, Number(values.get("limit")) || 25) };
  }
  const one = /^\/(artist|album)\/(\d+)(?:\/(top|albums|related))?(?:\?|$)/.exec(path);
  if (!one) return null;
  const id = await numberOf(one[1] as "artist" | "album", one[2]!, known);
  if (!id) return null;
  return one[1] === "album" ? wholeAlbum(id) : artistPart(id, one[3]);
}

const flat = (title: string) => nameKey(parseTitle(title).core) || nameKey(title);
export type TidalArtist = { id: string; albums: string[] };
/**
 * The one who made these records. TIDAL also puts several artists of one name together, and then
 * most of what it says is about the best known one. So most of what it lists has to be theirs.
 */
export function theOne<T extends TidalArtist>(artists: T[], titles: string[]): T | null {
  const theirs = new Set(titles.map(flat).filter(Boolean));
  const scored = artists.map((artist) => {
    const albums = [...new Set(artist.albums.map(flat).filter(Boolean))];
    return { artist, shared: albums.filter((title) => theirs.has(title)).length, all: albums.length };
  }).filter(({ shared, all }) => shared > 0 && shared * 2 >= all);
  return scored.sort((a, b) => b.shared - a.shared)[0]?.artist ?? null;
}

/** The albums on a page that was kept, and what came out since. Only when it is surely the same artist. */
export async function withNews<T extends { title: string }>(name: string, kept: T[], keptAt: number): Promise<Array<T | DzAlbum>> {
  if (!hasKeys() || !kept.length || Date.now() - keptAt < DAY) return kept;
  const same = (await search(name)).artists.filter((row) => sameName(row.name, name)).slice(0, 2);
  const titles = kept.map((album) => album.title);
  const there: Array<TidalArtist & { rows: DzAlbum[] }> = [];
  for (const { id } of same) { const rows = await albumsOf(toTidal(String(id))!, 0); there.push({ id: String(id), rows, albums: rows.map((row) => row.title) }); }
  const since = new Date(keptAt - 30 * DAY).toISOString().slice(0, 10);
  // New records are not in the copy yet, so they do not count against them.
  const artist = theOne(there.map((one) => ({ ...one, albums: one.rows.filter((row) => (row.release_date ?? "") < since).map((row) => row.title) })), titles);
  const old = new Set(titles.map(flat));
  return [...(artist?.rows ?? []).filter((row) => (row.release_date ?? "") >= since && !old.has(flat(row.title))), ...kept];
}
