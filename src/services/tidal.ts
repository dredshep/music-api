/**
 * Who goes with an artist, from TIDAL's official catalogue. It knows this for many
 * small artists that have too few listeners elsewhere. Needs the keys of a free
 * developer app; without them it has nothing to say.
 */
import { nameKey } from "../domain/normalization";
import { keptAnswer } from "./catalogue-copy";
import { artistSearchPath, deezerIsDown, findCatalogArtist, recordTitles, remember } from "./music-graph";
import { ask, forget, hasKeys, pace, type Ref, type Row } from "./tidal-ask";
import { theOne, type TidalArtist } from "./tidal-standin";

const DAY = 24 * 60 * 60 * 1000;
export { forget, pace, theOne };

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

/** The app finds an artist by name, and "Fresh" is a rapper before it is a punk band. */
async function nameLeadsTo(name: string, neighbour: TidalArtist): Promise<boolean> {
  try {
    // Without Deezer the name leads to TIDAL's own artist, and asking about twenty of them takes too long.
    if (deezerIsDown() && !keptAnswer(artistSearchPath(name))) return true;
    const found = await findCatalogArtist(name);
    return Boolean(found && theOne([neighbour], await recordTitles(found.id)));
  } catch {
    return true; // Nobody can tell right now.
  }
}

/** Names of artists that go with the one of this name who made these records, closest first. */
export async function similarTo(name: string, titles: string[]): Promise<string[]> {
  if (!hasKeys() || !nameKey(name)) return [];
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
      return [{ id, name: called, albums: ((row.relationships?.albums?.data ?? []) as Ref[]).flatMap((album) => rows.get(`albums:${album.id}`)?.attributes?.title ?? []) }];
    });
  }, (rows) => rows.length === 0);
  const right = await Promise.all(near.map((one) => nameLeadsTo(one.name, one)));
  return [...new Set(near.filter((_, at) => right[at]).map((one) => one.name))];
}
