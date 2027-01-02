/**
 * What goes with what: similar artists and songs, an artist's best-known
 * songs, styles, new releases and popularity.
 *
 * Everything comes from MusicBrainz and its sister project ListenBrainz.
 * It replaced Last.fm, which started refusing every request in late 2026.
 * Deezer's open catalogue fills in what those two do not have: artist photos
 * and a fast search.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { getConfig } from "../config";
import { getCache, setCache } from "../db/repositories/cache";
import { splitByArtist, type Namesake, type NameGroup } from "../domain/namesakes";
import { nameKey } from "../domain/normalization";
import { parseTitle, primaryArtist, versionTags } from "../domain/version-match";
import { AppError } from "../middleware/errors";
import { log } from "../middleware/logging";
import { isHollow, keep, keptAnswer, keptAt, knownAs } from "./catalogue-copy";
import { getSimilarRecordings } from "./listenbrainz";
import { askMetaBrainz } from "./metabrainz";
import * as musicbrainz from "./musicbrainz";
import { answerFor, toTidal, withNews } from "./tidal-standin";

const LB = "https://api.listenbrainz.org/1";
const LABS = "https://labs.api.listenbrainz.org";
const DEEZER = "https://api.deezer.com";
const USER_AGENT = "MusicAPI/1.0";
const DAY = 24 * 60 * 60 * 1000;
const SIMILAR_ARTISTS_ALGORITHM = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";

export type Period = "7day" | "1month" | "3month" | "6month" | "12month" | "overall";

export interface GraphArtist {
  name: string;
  mbid: string;
  playcount: number;
  rank: number;
  url: string;
}

export interface GraphSimilarArtist {
  name: string;
  mbid: string;
  /** 0-1, strongest first. */
  match: number;
  url: string;
}

export interface GraphTrack {
  name: string;
  artist: string;
  artistMbid: string;
  mbid: string;
  url: string;
  match: number;
  playcount: number;
  rank: number;
  album?: string;
  durationMs?: number;
  coverUrl?: string;
}

export interface GraphTrackProfile {
  listeners: number;
  playcount: number;
  releaseYear: number | null;
  tags: string[];
}

export interface GraphArtistProfile {
  mbid: string;
  name: string;
  /** Styles, most agreed-on first. */
  tags: Array<{ tag: string; count: number }>;
  area: string | null;
  beginYear: number | null;
  links: Record<string, string>;
}

export interface GraphRelease {
  releaseGroupMbid: string;
  title: string;
  artist: string;
  artistMbids: string[];
  date: string | null;
  type: string | null;
  secondaryTypes: string[];
  coverUrl: string | null;
  listenCount: number;
}

export interface ResolvedRecording {
  recordingMbid: string;
  artistMbids: string[];
  artist: string;
  title: string;
  releaseMbid: string | null;
  release: string | null;
}

// --- Asking politely ---------------------------------------------------------

/** Runs at most `size` calls at once; the rest wait their turn. */
function limiter(size: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

const lbSlots = limiter(4);
const deezerSlots = limiter(5);
/** Set when a service says it has had enough; nobody asks before then. */
const pausedUntil = { lb: 0, deezer: 0 };

async function waitForPause(service: keyof typeof pausedUntil) {
  const wait = pausedUntil[service] - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 30_000)));
}

async function askListenBrainz<T>(url: string, body?: unknown): Promise<T> {
  return lbSlots(async () => {
    const token = getConfig().LISTENBRAINZ_TOKEN;
    for (let attempt = 0; ; attempt++) {
      await waitForPause("lb");
      let res: Response;
      try {
        res = await askMetaBrainz(url, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            // Only ListenBrainz itself needs to know who is asking.
            ...(token && url.startsWith(LB) ? { Authorization: `Token ${token}` } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }, 20_000);
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (attempt < 1) continue;
        throw new AppError("LISTENBRAINZ_UNAVAILABLE", error instanceof Error ? error.message : "ListenBrainz did not answer", 502, true);
      }
      const remaining = Number(res.headers.get("x-ratelimit-remaining") ?? "1");
      const resetIn = Number(res.headers.get("x-ratelimit-reset-in") ?? "0");
      if (remaining <= 1 && resetIn > 0) pausedUntil.lb = Math.max(pausedUntil.lb, Date.now() + resetIn * 1000);
      if (res.status === 204) return null as T;
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        pausedUntil.lb = Math.max(pausedUntil.lb, Date.now() + Math.max(resetIn, 1 + attempt * 2) * 1000);
        await res.body?.cancel();
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new AppError("LISTENBRAINZ_UNAVAILABLE", `ListenBrainz returned ${res.status}: ${text.slice(0, 160)}`, 502, true);
      }
      return (await res.json()) as T;
    }
  });
}

/** So many failures after each other: Deezer is down or closed. Then it is asked only now and then, and TIDAL answers what the copy does not know. */
const DEEZER_FAILURES = 8;
const DEEZER_REST_MS = 2 * 60_000;
const DEEZER_LONGEST_REST_MS = 30 * 60_000;
export const deezer = { failures: 0, restUntil: 0 };
export const deezerIsDown = () => deezer.failures >= DEEZER_FAILURES;

/** Deezer's answer, or the copy of an earlier one, or else what TIDAL says. */
async function askDeezer<T>(path: string): Promise<T> {
  const number = /^\/(?:artist|album)\/(\d+)/.exec(path)?.[1];
  if (number && toTidal(number)) return fromTidal<T>(path, new AppError("CATALOG_NOTHING", "TIDAL has nothing there", 404));
  const earlier = () => keptAnswer<T>(path);
  let refusal: unknown = new AppError("CATALOG_UNAVAILABLE", "Deezer does not answer right now", 502, true);
  if (deezer.restUntil <= Date.now()) {
    // One of them finds out whether it is back, and the others do not wait for that.
    if (deezerIsDown()) deezer.restUntil = Date.now() + 15_000;
    try {
      const answer = await freshFromDeezer<T>(path);
      // Something that became nothing: that is how a closing door looks too.
      return (isHollow(answer) ? earlier() : null) ?? answer;
    } catch (error) { refusal = error; }
  }
  const old = earlier();
  if (old) { log("info", "deezer_copy_used", { path: path.slice(0, 120) }); return old; }
  if (!deezerIsDown()) throw refusal;
  const answer = await fromTidal<T>(path, refusal);
  const load = loading.getStore();
  if (load) load.standIn = true;
  return answer;
}

async function fromTidal<T>(path: string, otherwise: unknown): Promise<T> {
  const answer = (await answerFor(path, knownAs)) as T | null;
  if (answer === null) throw otherwise;
  return answer;
}

/** Only what Deezer says now. It goes into the copy. */
export async function freshFromDeezer<T>(path: string): Promise<T> {
  try {
    const answer = await fetchDeezer<T>(path);
    Object.assign(deezer, { failures: 0, restUntil: 0 });
    keep(path, answer);
    return answer;
  } catch (error) {
    if (error instanceof AppError && error.code === "CATALOG_NOTHING") deezer.failures = 0;
    else if (++deezer.failures >= DEEZER_FAILURES) {
      // Questions that were on their way together count as one more try.
      if (deezer.failures === DEEZER_FAILURES) log("warn", "deezer_resting", {});
      deezer.restUntil = Date.now() + Math.min(DEEZER_LONGEST_REST_MS, DEEZER_REST_MS * 2 ** Math.floor((deezer.failures - DEEZER_FAILURES) / 5));
    }
    throw error;
  }
}

async function fetchDeezer<T>(path: string): Promise<T> {
  return deezerSlots(async () => {
    for (let attempt = 0; ; attempt++) {
      await waitForPause("deezer");
      const res = await fetch(`${DEEZER}${path}`, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      }).catch((error: unknown) => { throw new AppError("CATALOG_UNAVAILABLE", `Deezer cannot be reached: ${error instanceof Error ? error.message : String(error)}`, 502, true); });
      const data = (await res.json().catch(() => null)) as (T & { error?: { code?: number; message?: string } }) | null;
      // Deezer reports "too many requests" inside a normal answer.
      if (data?.error?.code === 4 && attempt < 3) {
        pausedUntil.deezer = Date.now() + 5200;
        continue;
      }
      // "No data": there is no such album, or this artist has no playlists.
      if (data?.error?.code === 800) throw new AppError("CATALOG_NOTHING", data.error.message ?? "Deezer has nothing there", 404);
      if (!res.ok || !data || data.error) {
        throw new AppError("CATALOG_UNAVAILABLE", data?.error?.message ?? `Deezer returned ${res.status}`, 502, true);
      }
      return data;
    }
  });
}

const inflight = new Map<string, Promise<unknown>>();
/** Whether TIDAL had a part in an answer. Deezer's own is better for the app's memory, so that one is asked for again soon. */
const loading = new AsyncLocalStorage<{ standIn: boolean }>();
const STAND_IN_MS = 3 * DAY;

/** Remember an answer, and let simultaneous questions share one request. */
export async function remember<T>(key: string, ttlMs: number, load: () => Promise<T>, isEmpty?: (value: T) => boolean): Promise<T> {
  const cacheKey = `graph:v1:${key}`;
  const cached = getCache<T | { nothing: true }>(cacheKey);
  // A plain null would read as "not asked yet", and be asked again every time.
  if (cached !== null) return typeof cached === "object" && "nothing" in (cached as object) ? null as T : cached as T;
  const running = inflight.get(cacheKey) as Promise<T> | undefined;
  if (running) return running;
  const source = { standIn: false };
  const promise = loading.run(source, load)
    .then((value) => {
      // "Nothing found" is worth asking again soon.
      setCache(cacheKey, value === null ? { nothing: true } : value, Math.min(ttlMs, source.standIn ? STAND_IN_MS : ttlMs, isEmpty?.(value) ? 2 * DAY : ttlMs));
      return value;
    })
    .finally(() => inflight.delete(cacheKey));
  inflight.set(cacheKey, promise);
  return promise;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export { nameKey };
export const coverFromArchive = (caaId: number | null | undefined, releaseMbid: string | null | undefined) =>
  caaId && releaseMbid ? `https://coverartarchive.org/release/${releaseMbid}/${caaId}-250.jpg` : null;

// --- Finding IDs -------------------------------------------------------------

type LookupRow = {
  index?: number;
  recording_mbid?: string | null;
  artist_mbids?: string[] | null;
  artist_credit_name?: string | null;
  recording_name?: string | null;
  release_mbid?: string | null;
  release_name?: string | null;
};

/** Turn names into MusicBrainz IDs, 50 at a time. Unknown songs give null. */
export async function resolveRecordings(items: Array<{ artist: string; title: string }>): Promise<Array<ResolvedRecording | null>> {
  const out: Array<ResolvedRecording | null> = items.map(() => null);
  const missing: number[] = [];
  const keyOf = (item: { artist: string; title: string }) => `graph:v1:rec:${nameKey(item.artist)}|${nameKey(item.title)}`;
  items.forEach((item, index) => {
    const cached = getCache<{ value: ResolvedRecording | null }>(keyOf(item));
    if (cached) out[index] = cached.value;
    else missing.push(index);
  });

  await Promise.all(chunk(missing, 50).map(async (indexes) => {
    const rows = (await askListenBrainz<LookupRow[]>(`${LB}/metadata/lookup/`, {
      recordings: indexes.map((i) => ({
        artist_name: primaryArtist(items[i]!.artist),
        recording_name: parseTitle(items[i]!.title).core,
      })),
    })) ?? [];
    const byIndex = new Map(rows.map((row, position) => [row.index ?? position, row]));
    indexes.forEach((itemIndex, position) => {
      const row = byIndex.get(position);
      const value: ResolvedRecording | null = row?.recording_mbid
        ? {
            recordingMbid: row.recording_mbid,
            artistMbids: row.artist_mbids ?? [],
            artist: row.artist_credit_name ?? items[itemIndex]!.artist,
            title: row.recording_name ?? items[itemIndex]!.title,
            releaseMbid: row.release_mbid ?? null,
            release: row.release_name ?? null,
          }
        : null;
      out[itemIndex] = value;
      setCache(keyOf(items[itemIndex]!), { value }, value ? 90 * DAY : 14 * DAY);
    });
  }));
  return out;
}

async function resolveRecording(artist: string, title: string) {
  return (await resolveRecordings([{ artist, title }]))[0] ?? null;
}

async function resolveArtistBySong(name: string): Promise<{ mbid: string; name: string } | null> {
  const page = await findCatalogArtist(name);
  if (!page) return null;
  const top = await askDeezer<{ data?: DzTrack[] }>(`/artist/${page.id}/top?limit=5`);
  const songs = (top.data ?? []).filter((row) => nameKey(row.artist.name) === nameKey(page.name));
  const found = await resolveRecordings(songs.map((row) => ({ artist: row.artist.name, title: row.title })));
  for (const row of found) {
    if (row && row.artistMbids.length === 1 && nameKey(row.artist) === nameKey(page.name)) {
      return { mbid: row.artistMbids[0]!, name: row.artist };
    }
  }
  return null;
}

/** The MusicBrainz ID for an artist name; null when nobody has that name. */
export async function resolveArtist(name: string): Promise<{ mbid: string; name: string } | null> {
  const wanted = nameKey(primaryArtist(name));
  if (!wanted) return null;
  return remember(`artist:${wanted}`, 90 * DAY, async () => {
    // Quick way: any song of theirs that ListenBrainz knows names the artist.
    const quick = await resolveArtistBySong(name).catch(() => null);
    if (quick) return quick;
    const quoted = primaryArtist(name).replace(/["\\]/g, " ").trim();
    const rows = await musicbrainz.searchArtist(`artist:"${quoted}" OR alias:"${quoted}"`, 8);
    const exact = rows.find((row) => nameKey(row.name) === wanted)
      ?? rows.find((row) => row.aliases.some((alias) => nameKey(alias.name) === wanted));
    return exact ? { mbid: exact.id, name: exact.name } : null;
  }, (value) => value === null);
}

// --- Artists -----------------------------------------------------------------

export async function similarArtistsByMbid(mbid: string, limit = 50): Promise<GraphSimilarArtist[]> {
  const rows = await remember(`similar:${mbid}`, 21 * DAY, async () => {
    const data = await askListenBrainz<Array<{ artist_mbid?: string; name?: string; score?: number }>>(
      `${LABS}/similar-artists/json?artist_mbids=${mbid}&algorithm=${SIMILAR_ARTISTS_ALGORITHM}`,
    );
    const usable = (data ?? []).filter((row) => row.artist_mbid && row.name && row.artist_mbid !== mbid);
    const top = Math.max(1, ...usable.map((row) => row.score ?? 0));
    return usable
      .map((row) => ({
        name: row.name!,
        mbid: row.artist_mbid!,
        match: Math.max(0.01, Math.min(1, (row.score ?? 0) / top)),
        url: `https://musicbrainz.org/artist/${row.artist_mbid}`,
      }))
      .sort((a, b) => b.match - a.match);
  }, (value) => value.length === 0);
  return rows.slice(0, limit);
}

export async function getSimilarArtists(artist: string, limit = 30): Promise<GraphSimilarArtist[]> {
  const resolved = await resolveArtist(artist);
  return resolved ? similarArtistsByMbid(resolved.mbid, limit) : [];
}

type TopRecordingRow = {
  recording_mbid: string;
  recording_name: string;
  artist_name: string;
  artist_mbids?: string[];
  length?: number | null;
  release_name?: string | null;
  release_mbid?: string | null;
  caa_id?: number | null;
  caa_release_mbid?: string | null;
  total_listen_count?: number;
  total_user_count?: number;
};

export async function topTracksByMbid(mbid: string, limit = 20): Promise<GraphTrack[]> {
  const rows = await remember(`top:${mbid}`, 14 * DAY, async () => {
    const data = (await askListenBrainz<TopRecordingRow[]>(`${LB}/popularity/top-recordings-for-artist/${mbid}`)) ?? [];
    // One entry per song: the album version, not its live and remix cousins.
    const seen = new Set<string>();
    const kept: TopRecordingRow[] = [];
    for (const row of data) {
      if (!row.recording_name) continue;
      const title = parseTitle(row.recording_name);
      if (title.tags.size > 0 || versionTags(row.recording_name).has("live")) continue;
      const key = nameKey(title.core);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      kept.push(row);
      if (kept.length >= 60) break;
    }
    const top = Math.max(1, ...kept.map((row) => row.total_listen_count ?? 0));
    return kept.map((row, index): GraphTrack => ({
      name: row.recording_name,
      artist: row.artist_name,
      artistMbid: row.artist_mbids?.[0] ?? mbid,
      mbid: row.recording_mbid,
      url: `https://musicbrainz.org/recording/${row.recording_mbid}`,
      match: (row.total_listen_count ?? 0) / top,
      playcount: row.total_listen_count ?? 0,
      rank: index + 1,
      ...(row.release_name ? { album: row.release_name } : {}),
      ...(row.length ? { durationMs: row.length } : {}),
      ...(coverFromArchive(row.caa_id, row.caa_release_mbid) ? { coverUrl: coverFromArchive(row.caa_id, row.caa_release_mbid)! } : {}),
    }));
  }, (value) => value.length === 0);
  return rows.slice(0, limit);
}

export async function getArtistTopTracks(artist: string, limit = 20): Promise<GraphTrack[]> {
  const resolved = await resolveArtist(artist);
  return resolved ? topTracksByMbid(resolved.mbid, limit) : [];
}

type ArtistMetaRow = {
  artist_mbid: string;
  name: string;
  area?: string;
  begin_year?: number;
  rels?: Record<string, string>;
  tag?: { artist?: Array<{ tag: string; count: number; genre_mbid?: string }> };
};

/** Styles, origin and links for up to a few hundred artists. */
export async function artistProfiles(mbids: string[]): Promise<Map<string, GraphArtistProfile>> {
  const out = new Map<string, GraphArtistProfile>();
  const missing: string[] = [];
  for (const mbid of new Set(mbids)) {
    const cached = getCache<GraphArtistProfile>(`graph:v1:profile:${mbid}`);
    if (cached) out.set(mbid, cached);
    else missing.push(mbid);
  }
  await Promise.all(chunk(missing, 40).map(async (ids) => {
    const rows = (await askListenBrainz<ArtistMetaRow[]>(`${LB}/metadata/artist/?artist_mbids=${ids.join(",")}&inc=tag`)) ?? [];
    for (const row of rows) {
      const profile: GraphArtistProfile = {
        mbid: row.artist_mbid,
        name: row.name,
        tags: (row.tag?.artist ?? [])
          // Votes for a real genre count; "seen live" and the like do not.
          .filter((tag) => tag.count > 0 && tag.genre_mbid)
          .map((tag) => ({ tag: tag.tag.toLowerCase(), count: tag.count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 20),
        area: row.area ?? null,
        beginYear: row.begin_year ?? null,
        links: row.rels ?? {},
      };
      out.set(profile.mbid, profile);
      setCache(`graph:v1:profile:${profile.mbid}`, profile, 60 * DAY);
    }
  }));
  return out;
}

/** An artist's releases, most listened first. */
export async function artistReleases(mbid: string): Promise<GraphRelease[]> {
  return remember(`releases:${mbid}`, 3 * DAY, async () => {
    type Row = {
      release_group_mbid: string;
      total_listen_count?: number;
      artist?: { name?: string; artists?: Array<{ artist_mbid: string }> };
      release_group?: { name?: string; date?: string; type?: string; caa_id?: number; caa_release_mbid?: string };
    };
    const [popular, groups] = await Promise.all([
      askListenBrainz<Row[]>(`${LB}/popularity/top-release-groups-for-artist/${mbid}`).catch(() => [] as Row[]),
      musicbrainz.getAllReleaseGroups(mbid).catch(() => []),
    ]);
    const byId = new Map<string, GraphRelease>();
    for (const row of popular ?? []) {
      byId.set(row.release_group_mbid, {
        releaseGroupMbid: row.release_group_mbid,
        title: row.release_group?.name ?? "",
        artist: row.artist?.name ?? "",
        artistMbids: row.artist?.artists?.map((a) => a.artist_mbid) ?? [mbid],
        date: row.release_group?.date ?? null,
        type: row.release_group?.type ?? null,
        secondaryTypes: [],
        coverUrl: coverFromArchive(row.release_group?.caa_id, row.release_group?.caa_release_mbid),
        listenCount: row.total_listen_count ?? 0,
      });
    }
    const out: GraphRelease[] = groups.map((group) => {
      const known = byId.get(group.id);
      return {
        releaseGroupMbid: group.id,
        title: group.title,
        artist: known?.artist || group.artistCredit || "",
        artistMbids: known?.artistMbids ?? [mbid],
        date: group.firstReleaseDate || known?.date || null,
        type: group.primaryType ?? known?.type ?? null,
        secondaryTypes: group.secondaryTypes,
        coverUrl: known?.coverUrl ?? `https://coverartarchive.org/release-group/${group.id}/front-250`,
        listenCount: known?.listenCount ?? 0,
      };
    });
    const list = out.length > 0 ? out : [...byId.values()].filter((row) => row.title);
    return list.sort((a, b) => b.listenCount - a.listenCount);
  }, (value) => value.length === 0);
}

/** A compilation, soundtrack or DJ mix that is not by the artist, but has a song of theirs. */
export interface GraphAppearance {
  releaseMbid: string;
  title: string;
  artist: string;
  date: string | null;
  types: string[];
  coverUrl: string | null;
  listenCount: number;
}

const frontCover = (releaseMbid: string) => `https://coverartarchive.org/release/${releaseMbid}/front-250`;
const VARIOUS = /^(various|verschiedene|varios|divers|vari)\b/i;

/** What an artist can be heard on together with others, most played first. */
export async function artistAppearances(mbid: string): Promise<GraphAppearance[]> {
  return remember(`appears2:${mbid}`, 45 * DAY, async () => {
    const all = await musicbrainz.releasesWithSongBy(mbid);
    // One edition of each, and the one with a picture when there is one.
    const groups = new Map<string, musicbrainz.MBAppearance>();
    for (const row of all) {
      // A song on somebody's best-of is a guest part, no compilation to look through.
      if (!VARIOUS.test(row.artist) && !row.types.includes("DJ-mix")) continue;
      const known = groups.get(row.groupId);
      if (!known || (row.hasFront && !known.hasFront)) groups.set(row.groupId, row);
    }
    if (!groups.size) return [];
    type Heard = { release_group_mbid: string; total_listen_count?: number | null };
    const heard = await askListenBrainz<Heard[]>(`${LB}/popularity/release-group`, { release_group_mbids: [...groups.keys()] }).catch(() => [] as Heard[]);
    const plays = new Map((heard ?? []).map((row) => [row.release_group_mbid, row.total_listen_count ?? 0]));
    return [...groups.values()].map((row): GraphAppearance => ({
      releaseMbid: row.releaseId,
      title: row.title,
      artist: row.artist,
      date: row.date,
      types: row.types,
      coverUrl: row.hasFront ? frontCover(row.releaseId) : null,
      listenCount: plays.get(row.groupId) ?? 0,
    })).sort((a, b) => Number(Boolean(b.coverUrl)) - Number(Boolean(a.coverUrl)) || b.listenCount - a.listenCount);
  }, (value) => value.length === 0);
}

export interface GraphReleaseWithSongs {
  mbid: string;
  title: string;
  artist: string;
  date: string | null;
  label: string | null;
  types: string[];
  coverUrl: string | null;
  tracks: GraphTrack[];
}

/** One release with its songs, by its MusicBrainz ID. */
export async function releaseWithSongs(mbid: string): Promise<GraphReleaseWithSongs | null> {
  return remember(`release:${mbid}`, 90 * DAY, async () => {
    const release = await musicbrainz.getRelease(mbid);
    if (!release) return null;
    const coverUrl = release.hasFront ? frontCover(mbid) : null;
    return {
      mbid, title: release.title, artist: release.artist, date: release.date, label: release.label, types: release.types, coverUrl,
      tracks: release.tracks.map((track, index): GraphTrack => ({
        name: track.title,
        artist: track.artist || release.artist,
        artistMbid: "",
        mbid: track.recordingId,
        url: `https://musicbrainz.org/recording/${track.recordingId}`,
        match: 0,
        playcount: 0,
        rank: index + 1,
        album: release.title,
        ...(track.lengthMs ? { durationMs: track.lengthMs } : {}),
        ...(coverUrl ? { coverUrl } : {}),
      })),
    };
  }, (value) => value === null);
}

// --- Songs -------------------------------------------------------------------

export async function getSimilarTracks(artist: string, track: string, limit = 30): Promise<GraphTrack[]> {
  const resolved = await resolveRecording(artist, track);
  if (!resolved) return [];
  const rows = await remember(`similar-rec:${resolved.recordingMbid}`, 21 * DAY, () => getSimilarRecordings(resolved.recordingMbid, 60), (value) => value.length === 0);
  return rows.slice(0, limit).map((row, index) => ({
    name: row.title,
    artist: row.artist,
    artistMbid: "",
    mbid: row.recordingMbid,
    url: `https://musicbrainz.org/recording/${row.recordingMbid}`,
    match: row.score,
    playcount: 0,
    rank: index + 1,
  }));
}

type RecordingMetaRow = {
  artist?: { name?: string; artists?: Array<{ artist_mbid: string; name: string }> };
  recording?: { name?: string; length?: number };
  release?: { name?: string; year?: number; mbid?: string; caa_id?: number; caa_release_mbid?: string };
  tag?: { recording?: Array<{ tag: string; count: number }>; release_group?: Array<{ tag: string; count: number }>; artist?: Array<{ tag: string; count: number }> };
};

export async function recordingsByMbid(mbids: string[]): Promise<Map<string, GraphTrack & { releaseYear: number | null; tags: string[] }>> {
  const out = new Map<string, GraphTrack & { releaseYear: number | null; tags: string[] }>();
  const missing: string[] = [];
  for (const mbid of new Set(mbids)) {
    const cached = getCache<GraphTrack & { releaseYear: number | null; tags: string[] }>(`graph:v1:recmeta:${mbid}`);
    if (cached) out.set(mbid, cached);
    else missing.push(mbid);
  }
  await Promise.all(chunk(missing, 50).map(async (ids) => {
    const rows = (await askListenBrainz<Record<string, RecordingMetaRow>>(`${LB}/metadata/recording/`, {
      recording_mbids: ids,
      inc: "artist release tag",
    })) ?? {};
    for (const [mbid, row] of Object.entries(rows)) {
      const title = row.recording?.name;
      const artist = row.artist?.name;
      if (!title || !artist) continue;
      const cover = coverFromArchive(row.release?.caa_id, row.release?.caa_release_mbid);
      const value = {
        name: title,
        artist,
        artistMbid: row.artist?.artists?.[0]?.artist_mbid ?? "",
        mbid,
        url: `https://musicbrainz.org/recording/${mbid}`,
        match: 0,
        playcount: 0,
        rank: 0,
        ...(row.release?.name ? { album: row.release.name } : {}),
        ...(row.recording?.length ? { durationMs: row.recording.length } : {}),
        ...(cover ? { coverUrl: cover } : {}),
        releaseYear: row.release?.year ?? null,
        tags: [...(row.tag?.recording ?? []), ...(row.tag?.release_group ?? []), ...(row.tag?.artist ?? [])]
          .sort((a, b) => b.count - a.count)
          .map((tag) => tag.tag.toLowerCase())
          .filter((tag, index, all) => all.indexOf(tag) === index)
          .slice(0, 15),
      };
      out.set(mbid, value);
      setCache(`graph:v1:recmeta:${mbid}`, value, 60 * DAY);
    }
  }));
  return out;
}

/** How many people play a song, when it came out, and its styles. */
export async function getTrackProfile(artist: string, track: string): Promise<GraphTrackProfile> {
  const resolved = await resolveRecording(artist, track);
  if (!resolved) return { listeners: 0, playcount: 0, releaseYear: null, tags: [] };
  return remember(`track-profile:${resolved.recordingMbid}`, 30 * DAY, async () => {
    const [meta, popularity] = await Promise.all([
      recordingsByMbid([resolved.recordingMbid]),
      askListenBrainz<Array<{ total_listen_count?: number | null; total_user_count?: number | null }>>(`${LB}/popularity/recording`, {
        recording_mbids: [resolved.recordingMbid],
      }).catch(() => []),
    ]);
    const row = meta.get(resolved.recordingMbid);
    return {
      listeners: popularity?.[0]?.total_user_count ?? 0,
      playcount: popularity?.[0]?.total_listen_count ?? 0,
      releaseYear: row?.releaseYear ?? null,
      tags: row?.tags ?? [],
    };
  });
}

/** Songs for a style. `from` and `to` pick how well known they are, 0-100. Several styles: songs that have all of them. */
export async function tagTracks(tag: string | string[], options: { from?: number; to?: number; count?: number } = {}): Promise<GraphTrack[]> {
  const from = options.from ?? 40;
  const to = options.to ?? 100;
  const count = options.count ?? 80;
  const names = [tag].flat().map((name) => name.trim().toLowerCase());
  return remember(`tag:${names.join("+")}:${from}:${to}:${count}`, 5 * DAY, async () => {
    const rows = (await askListenBrainz<Array<{ recording_mbid: string; percent?: number }>>(
      `${LB}/lb-radio/tags?${names.map((name) => `tag=${encodeURIComponent(name)}`).join("&")}&operator=${names.length > 1 ? "AND" : "OR"}&pop_begin=${from}&pop_end=${to}&count=${count}`,
    )) ?? [];
    const meta = await recordingsByMbid(rows.map((row) => row.recording_mbid));
    return rows
      .flatMap((row) => {
        const track = meta.get(row.recording_mbid);
        if (!track || parseTitle(track.name).tags.size > 0) return [];
        return [{ ...track, match: Math.max(0.05, (row.percent ?? 50) / 100) }];
      })
      .sort((a, b) => b.match - a.match)
      .map((track, index) => ({ ...track, rank: index + 1 }));
  }, (value) => value.length === 0);
}

/** Fewer songs than this do not make a station. */
const ENOUGH_TAGGED = 40;

/** Other ways to say a style: "occitan folk" is also "occitan folk music", and "occitan" together with "folk". */
export function otherTags(tag: string): string[][] {
  const words = tag.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const plain = words.length > 1 && words.at(-1) === "music" ? words.slice(0, -1) : words;
  if (!plain.length) return [];
  const other = plain.length < words.length ? plain : [...plain, "music"];
  const parts = plain.slice(1, 5).map((_, at) => [plain.slice(0, at + 1).join(" "), plain.slice(at + 1).join(" ")]);
  return [[other.join(" ")], ...parts];
}

/** Songs for a style somebody typed. Styles that people rarely use as a tag are looked for in other words too. */
export async function getTagTopTracks(tag: string, limit = 30): Promise<GraphTrack[]> {
  const options = { count: Math.max(80, limit) };
  const exact = await tagTracks(tag, options);
  if (exact.length >= Math.min(limit, ENOUGH_TAGGED)) return exact.slice(0, limit);
  const more = await Promise.allSettled(otherTags(tag).map((tags) => tagTracks(tags, options)));
  const songs = new Map(exact.map((track) => [track.mbid, track]));
  for (const result of more) {
    if (result.status !== "fulfilled") continue;
    // Close, but not what was asked for word by word.
    for (const track of result.value) if (!songs.has(track.mbid)) songs.set(track.mbid, { ...track, match: track.match * 0.8 });
  }
  const failed = more.find((result) => result.status === "rejected");
  if (!songs.size && failed) throw failed.reason;
  return [...songs.values()].slice(0, limit).map((track, index) => ({ ...track, rank: index + 1 }));
}

/** The track list of an album, with lengths, from MusicBrainz. */
export async function getAlbumTracks(artist: string, album: string): Promise<GraphTrack[]> {
  const title = parseTitle(album).core;
  return remember(`album:${nameKey(primaryArtist(artist))}|${nameKey(title)}`, 60 * DAY, async () => {
    const release = await musicbrainz.findRelease(primaryArtist(artist), title);
    if (!release) return [];
    const tracks = await musicbrainz.getReleaseTracks(release.id);
    return tracks.map((track, index): GraphTrack => ({
      name: track.title,
      artist: track.artist || artist,
      artistMbid: "",
      mbid: track.recordingId,
      url: `https://musicbrainz.org/recording/${track.recordingId}`,
      match: 1 - index / Math.max(1, tracks.length * 2),
      playcount: 0,
      rank: index + 1,
      album: release.title,
      ...(track.lengthMs ? { durationMs: track.lengthMs } : {}),
    }));
  }, (value) => value.length === 0);
}

// --- New music ---------------------------------------------------------------

export async function freshReleases(days = 14): Promise<GraphRelease[]> {
  const bounded = Math.max(1, Math.min(90, Math.floor(days)));
  return remember(`fresh:${bounded}`, DAY / 2, async () => {
    type Row = {
      release_group_mbid: string; release_name: string; artist_credit_name: string; artist_mbids?: string[];
      release_date?: string; release_group_primary_type?: string; release_group_secondary_type?: string | null;
      caa_id?: number | null; caa_release_mbid?: string | null; listen_count?: number;
    };
    const data = await askListenBrainz<{ payload?: { releases?: Row[] } }>(
      `${LB}/explore/fresh-releases/?days=${bounded}&past=true&future=false&sort=release_date`,
    );
    return (data?.payload?.releases ?? []).map((row) => ({
      releaseGroupMbid: row.release_group_mbid,
      title: row.release_name,
      artist: row.artist_credit_name,
      artistMbids: row.artist_mbids ?? [],
      date: row.release_date ?? null,
      type: row.release_group_primary_type ?? null,
      secondaryTypes: row.release_group_secondary_type ? [row.release_group_secondary_type] : [],
      coverUrl: coverFromArchive(row.caa_id, row.caa_release_mbid),
      listenCount: row.listen_count ?? 0,
    }));
  }, (value) => value.length === 0);
}

// --- The user's own listening, from ListenBrainz --------------------------------

const RANGE: Record<Period, string> = {
  "7day": "week",
  "1month": "month",
  "3month": "quarter",
  "6month": "half_yearly",
  "12month": "year",
  overall: "all_time",
};

export async function getTopArtists(period: Period = "overall", limit = 50): Promise<GraphArtist[]> {
  const user = getConfig().LISTENBRAINZ_USERNAME;
  if (!user) return [];
  const data = await askListenBrainz<{ payload?: { artists?: Array<{ artist_name: string; artist_mbid?: string | null; listen_count: number }> } } | null>(
    `${LB}/stats/user/${encodeURIComponent(user)}/artists?range=${RANGE[period]}&count=${Math.min(100, limit)}`,
  );
  return (data?.payload?.artists ?? []).map((row, index) => ({
    name: row.artist_name,
    mbid: row.artist_mbid ?? "",
    playcount: row.listen_count,
    rank: index + 1,
    url: row.artist_mbid ? `https://musicbrainz.org/artist/${row.artist_mbid}` : "",
  }));
}

export async function getUserTopTracks(period: Period = "overall", limit = 100): Promise<GraphTrack[]> {
  const user = getConfig().LISTENBRAINZ_USERNAME;
  if (!user) return [];
  type Row = { track_name: string; artist_name: string; artist_mbids?: string[]; recording_mbid?: string | null; listen_count: number };
  const rows: Row[] = [];
  for (let offset = 0; offset < limit; offset += 100) {
    const data = await askListenBrainz<{ payload?: { recordings?: Row[] } } | null>(
      `${LB}/stats/user/${encodeURIComponent(user)}/recordings?range=${RANGE[period]}&count=${Math.min(100, limit - offset)}&offset=${offset}`,
    );
    const page = data?.payload?.recordings ?? [];
    rows.push(...page);
    if (page.length < 100) break;
  }
  const top = Math.max(1, ...rows.map((row) => row.listen_count));
  return rows.map((row, index) => ({
    name: row.track_name,
    artist: row.artist_name,
    artistMbid: row.artist_mbids?.[0] ?? "",
    mbid: row.recording_mbid ?? "",
    url: row.recording_mbid ? `https://musicbrainz.org/recording/${row.recording_mbid}` : "",
    match: row.listen_count / top,
    playcount: row.listen_count,
    rank: index + 1,
  }));
}

// --- Photos and search, from Deezer ----------------------------------------------

export interface CatalogTrack {
  id: string;
  title: string;
  artist: string;
  artistId: string;
  album: string;
  albumId: string;
  durationMs: number;
  coverUrl: string | null;
  explicit: boolean;
  isrc: string | null;
}
export interface CatalogAlbum {
  id: string; title: string; artist: string; artistId: string; coverUrl: string | null; trackCount: number | null; type: string | null; date: string | null;
}
export interface CatalogArtist {
  id: string; name: string; imageUrl: string | null; fans: number;
}

type DzArtist = { id: number; name: string; picture_medium?: string; nb_fan?: number };
type DzAlbum = { label?: string; genres?: { data?: Array<{ id: number }> }; contributors?: DzArtist[]; id: number; title: string; cover_medium?: string; artist?: DzArtist; nb_tracks?: number; record_type?: string; release_date?: string; tracks?: { data?: DzTrack[] } };
type DzTrack = { id: number; title: string; duration: number; explicit_lyrics?: boolean; isrc?: string; artist: DzArtist; album?: DzAlbum };

// The copy finds an answer by its question, so everybody asks in the same words.
export const albumPath = (id: string) => `/album/${id}`;
export const artistPaths = (id: string) => ({ artist: `/artist/${id}`, top: `/artist/${id}/top?limit=30`, albums: `/artist/${id}/albums?limit=100`, related: `/artist/${id}/related?limit=18` });
export const artistSearchPath = (name: string) => `/search/artist?q=${encodeURIComponent(primaryArtist(name))}&limit=8`;
export type ArtistSearch = { data?: DzArtist[] };
/** Of everybody with this name, the one with the most fans. */
export function bestKnown(name: string, found: ArtistSearch): CatalogArtist | null {
  const wanted = nameKey(primaryArtist(name));
  const same = (found.data ?? []).filter((row) => nameKey(row.name) === wanted).sort((a, b) => (b.nb_fan ?? 0) - (a.nb_fan ?? 0));
  return same[0] ? toArtist(same[0]) : null;
}

const photo = (url: string | undefined) => (url && !url.includes("/artist//") && !url.includes("/cover//") ? url : null);
const toTrack = (row: DzTrack, album?: DzAlbum): CatalogTrack => ({
  id: String(row.id),
  title: row.title,
  artist: row.artist.name,
  artistId: String(row.artist.id),
  album: (row.album ?? album)?.title ?? "",
  albumId: String((row.album ?? album)?.id ?? ""),
  durationMs: row.duration * 1000,
  coverUrl: photo((row.album ?? album)?.cover_medium),
  explicit: Boolean(row.explicit_lyrics),
  isrc: row.isrc ?? null,
});
const toAlbum = (row: DzAlbum, artist?: DzArtist): CatalogAlbum => ({
  id: String(row.id),
  title: row.title,
  artist: (row.artist ?? artist)?.name ?? "",
  artistId: String((row.artist ?? artist)?.id ?? ""),
  coverUrl: photo(row.cover_medium),
  trackCount: row.nb_tracks ?? null,
  type: row.record_type ?? null,
  date: row.release_date ?? null,
});
const toArtist = (row: DzArtist): CatalogArtist => ({ id: String(row.id), name: row.name, imageUrl: photo(row.picture_medium), fans: row.nb_fan ?? 0 });

export async function searchCatalog(query: string): Promise<{ tracks: CatalogTrack[]; albums: CatalogAlbum[]; artists: CatalogArtist[] }> {
  const q = query.trim().replace(/\s+/g, " ").slice(0, 200);
  return remember(`search:${q.toLowerCase()}`, DAY, async () => {
    const encoded = encodeURIComponent(q);
    const [tracks, albums, artists] = await Promise.all([
      askDeezer<{ data?: DzTrack[] }>(`/search?q=${encoded}&limit=30`),
      askDeezer<{ data?: DzAlbum[] }>(`/search/album?q=${encoded}&limit=18`).catch(() => ({ data: [] })),
      askDeezer<{ data?: DzArtist[] }>(`/search/artist?q=${encoded}&limit=12`).catch(() => ({ data: [] })),
    ]);
    return {
      tracks: (tracks.data ?? []).map((row) => toTrack(row)),
      albums: (albums.data ?? []).map((row) => toAlbum(row)),
      artists: (artists.data ?? []).map(toArtist),
    };
  });
}

export async function catalogAlbum(id: string): Promise<(CatalogAlbum & { tracks: CatalogTrack[]; label: string | null; genres: number[]; artistIds: string[] }) | null> {
  return remember(`dz-album2:${id}`, 14 * DAY, async () => {
    const row = await askDeezer<DzAlbum>(albumPath(id));
    return {
      ...toAlbum(row), tracks: (row.tracks?.data ?? []).map((track) => toTrack(track, row)),
      label: row.label?.trim() || null, genres: (row.genres?.data ?? []).map((genre) => genre.id), artistIds: (row.contributors ?? []).map((artist) => String(artist.id)),
    };
  });
}

/** Everybody MusicBrainz knows by exactly this name, with what they made. What one artist alone made is not asked. */
const namesakesKey = (name: string) => `namesakes:${nameKey(name)}`;
async function namesakesOf(name: string): Promise<Namesake[]> {
  return remember(namesakesKey(name), 45 * DAY, async () => {
    const wanted = nameKey(name);
    const found = await musicbrainz.searchArtist(`artist:"${name.replace(/["\\]/g, " ").trim()}"`, 100);
    const same = found.filter((row) => nameKey(row.name) === wanted).slice(0, 40);
    const made = same.length > 1 ? await musicbrainz.releaseGroupsOf(same.map((row) => row.id)) : [];
    return same.map((row) => ({
      mbid: row.id, note: row.disambiguation?.trim() || null,
      releases: made.filter((release) => release.artistMbids.includes(row.id)).map(({ title, year }) => ({ title, year })),
    }));
  });
}

/** One of several artists on a page of the catalogue: the numbers of their releases, and the songs on those. */
export interface CatalogGroup extends NameGroup { songs: string[] }
/**
 * Deezer puts artists who share a name on one page. This says which releases go together, the largest group first.
 * One group or none: the page is about one artist. `known`: null instead of asking MusicBrainz, which can take seconds.
 */
export async function catalogGroups(id: string, known = false): Promise<CatalogGroup[] | null> {
  const { artist, albums } = await catalogArtist(id);
  if (albums.length < 2) return [];
  if (known && getCache(`graph:v1:${namesakesKey(artist.name)}`) === null) return null;
  const namesakes = await namesakesOf(artist.name);
  if (namesakes.length < 2) return [];
  const ids = albums.map((album) => album.id).sort();
  // TIDAL answers too slowly to go through everything they made. The titles have to do then.
  const atHand = (album: string) => !toTidal(album) && (!deezerIsDown() || keptAt(albumPath(album)) > 0);
  return remember(`dz-groups:${id}:${Bun.hash(ids.join(","))}`, 30 * DAY, async () => {
    const full = new Map((await Promise.all(ids.filter(atHand).map((album) => catalogAlbum(album).catch(nothing)))).flatMap((album) => (album ? [[album.id, album] as const] : [])));
    const groups = splitByArtist(artist.name, albums.map((album) => {
      const more = full.get(album.id);
      return { id: album.id, title: album.title, date: album.date, label: more?.label ?? null, genres: more?.genres ?? [], guests: (more?.artistIds ?? []).filter((other) => other !== id), songs: more?.tracks.map((track) => track.title) ?? [] };
    }), namesakes);
    return groups.length < 2 ? [] : groups.map((group) => ({ ...group, songs: [...new Set(group.releases.flatMap((album) => full.get(album)?.tracks.map((track) => track.title) ?? []))] }));
  });
}

/** An artist page: photo, best-known songs and releases. */
export async function catalogArtist(id: string): Promise<{ artist: CatalogArtist; top: CatalogTrack[]; albums: CatalogAlbum[]; related: CatalogArtist[] }> {
  const paths = artistPaths(id);
  return remember(`dz-artist:${id}`, 2 * DAY, async () => {
    const [artist, top, albums, related] = await Promise.all([
      askDeezer<DzArtist>(paths.artist),
      askDeezer<{ data?: DzTrack[] }>(paths.top).catch(() => ({ data: [] })),
      askDeezer<{ data?: DzAlbum[] }>(paths.albums).catch(() => ({ data: [] })),
      askDeezer<{ data?: DzArtist[] }>(paths.related).catch(() => ({ data: [] })),
    ]);
    // Without Deezer the copy stands still, and TIDAL knows what came out since.
    const records: DzAlbum[] = deezerIsDown() && !toTidal(id) ? await withNews(artist.name, albums.data ?? [], keptAt(paths.albums)).catch(() => albums.data ?? []) : albums.data ?? [];
    return {
      artist: toArtist(artist),
      top: (top.data ?? []).map((row) => toTrack(row)),
      albums: records.map((row) => toAlbum(row, artist)),
      related: (related.data ?? []).map(toArtist),
    };
  });
}

/** Only the names of their records, which is one question instead of four. */
export const recordTitles = (id: string) => remember(`dz-titles:${id}`, 30 * DAY, async () =>
  ((await askDeezer<{ data?: DzAlbum[] }>(artistPaths(id).albums)).data ?? []).map((row) => row.title), (titles) => titles.length === 0);

/** An artist's best-known songs in the open catalogue. */
export async function catalogTop(id: string): Promise<CatalogTrack[]> {
  return remember(`dz-top:${id}`, 14 * DAY, async () => {
    const top = await askDeezer<{ data?: DzTrack[] }>(artistPaths(id).top);
    return (top.data ?? []).map((row) => toTrack(row));
  }, (value) => value.length === 0);
}

export interface CatalogPlaylist { id: string; title: string; tracks: CatalogTrack[] }

/** Playlists that people gave this name, with their songs. What people file together says more than any style tag. */
export async function playlistsCalled(name: string, limit = 8): Promise<CatalogPlaylist[]> {
  const q = name.trim().replace(/\s+/g, " ").slice(0, 100);
  return remember(`dz-playlists:${q.toLowerCase()}:${limit}`, 7 * DAY, async () => {
    const found = await askDeezer<{ data?: Array<{ id: number; title: string; nb_tracks?: number }> }>(`/search/playlist?q=${encodeURIComponent(q)}&limit=${limit * 2}`);
    // A handful of songs is no style yet, and with a thousand of them it is somebody's whole collection.
    const usable = (found.data ?? []).filter((row) => (row.nb_tracks ?? 0) >= 8 && row.nb_tracks! <= 400).slice(0, limit);
    const lists = await Promise.all(usable.map(async (row) => {
      const tracks = await askDeezer<{ data?: DzTrack[] }>(`/playlist/${row.id}/tracks?limit=100`).catch(() => ({ data: [] }));
      return { id: String(row.id), title: row.title, tracks: (tracks.data ?? []).filter((track) => track.artist?.name).map((track) => toTrack(track)) };
    }));
    return lists.filter((list) => list.tracks.length);
  }, (value) => value.length === 0);
}

/** A playlist somebody shares, without its songs. */
export interface CatalogListCard { id: string; title: string; by: string; coverUrl: string | null; trackCount: number | null }
export interface CatalogList extends CatalogListCard { description: string; fans: number; tracks: CatalogTrack[] }

type DzPlaylist = {
  id: number; title: string; description?: string; nb_tracks?: number; fans?: number; public?: boolean; picture_medium?: string;
  user?: { name?: string }; creator?: { name?: string }; tracks?: { data?: DzTrack[] };
};
const toList = (row: DzPlaylist): CatalogListCard => ({
  id: String(row.id), title: row.title.trim(), by: row.creator?.name ?? row.user?.name ?? "", coverUrl: photo(row.picture_medium), trackCount: row.nb_tracks ?? null,
});
const nothing = (error: unknown) => { if (error instanceof AppError && error.code === "CATALOG_NOTHING") return null; throw error; };

/** Playlists that have a song of this artist. */
export async function catalogArtistPlaylists(id: string): Promise<CatalogListCard[]> {
  return remember(`dz-artist-lists:${id}`, 7 * DAY, async () => {
    const found = await askDeezer<{ data?: DzPlaylist[] }>(`/artist/${id}/playlists?limit=40`).catch(nothing);
    return (found?.data ?? []).filter((row) => row.title?.trim()).map(toList);
  }, (value) => value.length === 0);
}

/** Playlists by name, to show as cards. */
export async function searchPlaylists(query: string, limit = 18): Promise<CatalogListCard[]> {
  const q = query.trim().replace(/\s+/g, " ").slice(0, 200);
  return remember(`dz-list-cards:${q.toLowerCase()}:${limit}`, 3 * DAY, async () => {
    const found = await askDeezer<{ data?: DzPlaylist[] }>(`/search/playlist?q=${encodeURIComponent(q)}&limit=${limit * 2}`).catch(nothing);
    // Fewer than five songs is somebody's try-out.
    return (found?.data ?? []).filter((row) => row.title?.trim() && (row.nb_tracks ?? 0) >= 5).slice(0, limit).map(toList);
  }, (value) => value.length === 0);
}

/** One shared playlist with its songs. */
export async function catalogPlaylist(id: string): Promise<CatalogList | null> {
  return remember(`dz-list:${id}`, DAY, async () => {
    const row = await askDeezer<DzPlaylist>(`/playlist/${id}`).catch(nothing);
    if (!row) return null;
    const tracks = (row.tracks?.data ?? []).filter((track) => track.artist?.name).map((track) => toTrack(track));
    return { ...toList(row), description: row.description?.trim() ?? "", fans: row.fans ?? 0, tracks };
  }, (value) => value === null);
}

/** Deezer's page for an artist name. Only an exact name counts. */
export async function findCatalogArtist(name: string): Promise<CatalogArtist | null> {
  const wanted = nameKey(primaryArtist(name));
  if (!wanted) return null;
  return remember(`dz-find-artist:${wanted}`, 60 * DAY, async () => bestKnown(name, await askDeezer<ArtistSearch>(artistSearchPath(name))), (value) => value === null);
}

/**
 * Deezer's exact search (artist:"…" album:"…") knows nothing of some artists, Björk and Portishead
 * among them. The plain search does, so it gets the second try.
 */
async function lookUp<T, R>(where: "/search" | "/search/album", artist: string, kind: "album" | "track", title: string, choose: (rows: T[]) => R | null): Promise<R | null> {
  const [who, what] = [artist, title].map((text) => text.replace(/"/g, " ").trim());
  for (const q of [`artist:"${who}" ${kind}:"${what}"`, `${who} ${what}`]) {
    const data = await askDeezer<{ data?: T[] }>(`${where}?q=${encodeURIComponent(q)}&limit=25`);
    const found = choose(data.data ?? []);
    if (found) return found;
  }
  return null;
}

/** One release with its songs, by artist and name. */
export async function findCatalogAlbum(artist: string, title: string): Promise<(CatalogAlbum & { tracks: CatalogTrack[] }) | null> {
  const wantedArtist = nameKey(primaryArtist(artist));
  const wantedTitle = nameKey(parseTitle(title).core);
  if (!wantedArtist || !wantedTitle) return null;
  const tags = parseTitle(title).tags;
  const id = await remember(`dz-find-album2:${wantedArtist}|${nameKey(title)}`, 30 * DAY, () => lookUp<DzAlbum, string>("/search/album", primaryArtist(artist), "album", parseTitle(title).core, (all) => {
    const rows = all.filter((row) => nameKey(row.artist?.name ?? "") === wantedArtist && nameKey(parseTitle(row.title).core) === wantedTitle);
    // The album itself before its live version, and before a single of the same name.
    const off = (row: DzAlbum) => {
      const own = parseTitle(row.title).tags;
      return [...own].filter((tag) => !tags.has(tag)).length * 4 + [...tags].filter((tag) => !own.has(tag)).length * 4 + (nameKey(row.title) === nameKey(title) ? 0 : 1) + (row.record_type === "single" ? 2 : 0);
    };
    const best = rows.sort((a, b) => off(a) - off(b))[0];
    return best ? String(best.id) : null;
  }), (value) => value === null);
  return id ? catalogAlbum(id) : null;
}

/** Cover, length and ISRC for one song by name. */
export async function findCatalogTrack(artist: string, title: string, durationMs?: number): Promise<CatalogTrack | null> {
  const wantedTitle = parseTitle(title);
  const wantedArtist = nameKey(primaryArtist(artist));
  return remember(`dz-find-track:${wantedArtist}|${nameKey(title)}|${durationMs ? Math.round(durationMs / 4000) : ""}`, 60 * DAY, () => lookUp<DzTrack, CatalogTrack>("/search", primaryArtist(artist), "track", wantedTitle.core, (all) => {
    const rows = all.filter((row) => {
      if (nameKey(parseTitle(row.title).core) !== nameKey(wantedTitle.core)) return false;
      if (!nameKey(row.artist.name).includes(wantedArtist) && !wantedArtist.includes(nameKey(row.artist.name))) return false;
      const tags = parseTitle(row.title).tags;
      return [...tags].every((tag) => wantedTitle.tags.has(tag)) && [...wantedTitle.tags].every((tag) => tags.has(tag));
    });
    if (durationMs) rows.sort((a, b) => Math.abs(a.duration * 1000 - durationMs) - Math.abs(b.duration * 1000 - durationMs));
    return rows[0] ? toTrack(rows[0]) : null;
  }), (value) => value === null);
}

export async function ping(): Promise<boolean> {
  try {
    await askListenBrainz(`${LB}/stats/sitewide/artists?count=1&range=week`);
    return true;
  } catch (error) {
    log("warn", "music_graph_unreachable", { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
