/** Manager-only: what goes with what, for mixes, artist pages and search. */
import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../middleware/errors";
import { copyState, wantArtists } from "../services/catalogue-round";
import * as musicGraph from "../services/music-graph";
import { similarTo } from "../services/tidal";
import { unhurried } from "../services/tidal-ask";

export const graphRoutes = new Hono();

const mbid = z.string().uuid();
const numericId = z.string().regex(/^\d{1,15}$/);

function valid<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", parsed.error.issues.map((issue) => issue.message).join("; "), 400);
  return parsed.data;
}

const bodyOf = (c: { req: { json: () => Promise<unknown> } }) => c.req.json().catch(() => ({}));
/** More than this is for a mix, and not for a page that somebody looks at. */
const MANY = 20;
/** `?later=1`: the page can be read without it. */
const inTurn = <T>(later: string | undefined, work: () => Promise<T>) => (later ? unhurried(work) : work());
const count = (fallback: number, max: number) => z.coerce.number().int().min(1).max(max).catch(fallback);

/** Names in, MusicBrainz IDs out. */
graphRoutes.post("/graph/recordings/resolve", async (c) => {
  const body = valid(z.object({
    items: z.array(z.object({ artist: z.string().min(1).max(500), title: z.string().min(1).max(500) })).min(1).max(200),
  }), await bodyOf(c));
  return c.json({ results: await musicGraph.resolveRecordings(body.items) });
});

graphRoutes.post("/graph/artists/profiles", async (c) => {
  const body = valid(z.object({ mbids: z.array(mbid).min(1).max(400) }), await bodyOf(c));
  return c.json({ profiles: Object.fromEntries(await musicGraph.artistProfiles(body.mbids)) });
});

graphRoutes.get("/graph/artists/resolve", async (c) => {
  const name = valid(z.string().min(1).max(500), c.req.query("name"));
  const [artist, page] = await Promise.all([
    musicGraph.resolveArtist(name).catch(() => null),
    musicGraph.findCatalogArtist(name).catch(() => null),
  ]);
  return c.json({ artist, page });
});

graphRoutes.get("/graph/artists/:mbid/similar", async (c) => {
  const id = valid(mbid, c.req.param("mbid"));
  return c.json({ artists: await musicGraph.similarArtistsByMbid(id, count(40, 100).parse(c.req.query("limit"))) });
});

/** Who a name belongs to, for artists the open catalogue does not have. */
graphRoutes.get("/graph/artist", async (c) => {
  return c.json({ artist: await musicGraph.resolveArtist(valid(z.string().min(1).max(500), c.req.query("name"))) });
});

graphRoutes.get("/graph/artists/:mbid/top", async (c) => {
  const id = valid(mbid, c.req.param("mbid"));
  return c.json({ tracks: await musicGraph.topTracksByMbid(id, count(20, 60).parse(c.req.query("limit"))) });
});

graphRoutes.get("/graph/artists/:mbid/releases", async (c) => {
  return c.json({ releases: await musicGraph.artistReleases(valid(mbid, c.req.param("mbid"))) });
});

/** Compilations, soundtracks and DJ mixes that have a song of theirs. */
graphRoutes.get("/graph/artists/:mbid/appearances", async (c) => {
  return c.json({ releases: await musicGraph.artistAppearances(valid(mbid, c.req.param("mbid"))) });
});

graphRoutes.get("/graph/releases/fresh", async (c) => {
  return c.json({ releases: await musicGraph.freshReleases(count(14, 90).parse(c.req.query("days"))) });
});

graphRoutes.get("/graph/releases/:mbid", async (c) => {
  return c.json({ release: await musicGraph.releaseWithSongs(valid(mbid, c.req.param("mbid"))) });
});

graphRoutes.get("/graph/tracks/similar", async (c) => {
  const query = valid(z.object({ artist: z.string().min(1).max(500), title: z.string().min(1).max(500), limit: count(40, 60) }), c.req.query());
  return c.json({ tracks: await musicGraph.getSimilarTracks(query.artist, query.title, query.limit) });
});

graphRoutes.get("/graph/tags/:tag/tracks", async (c) => {
  const tag = valid(z.string().min(1).max(100), c.req.param("tag"));
  const query = valid(z.object({
    from: z.coerce.number().int().min(0).max(100).catch(40),
    to: z.coerce.number().int().min(1).max(100).catch(100),
    count: count(80, 200),
  }), c.req.query());
  return c.json({ tracks: await musicGraph.tagTracks(tag, query) });
});

/** An album's own track list with lengths, used to check downloads against. */
graphRoutes.get("/graph/album", async (c) => {
  const query = valid(z.object({ artist: z.string().min(1).max(500), title: z.string().min(1).max(500) }), c.req.query());
  return c.json({ tracks: await musicGraph.getAlbumTracks(query.artist, query.title) });
});

// --- The open catalogue: search, albums and artists that are not owned ---

graphRoutes.get("/catalogue/search", async (c) => {
  return c.json(await musicGraph.searchCatalog(valid(z.string().min(1).max(200), c.req.query("q"))));
});

graphRoutes.get("/catalogue/playlists", async (c) => {
  return c.json({ playlists: await musicGraph.playlistsCalled(valid(z.string().min(1).max(100), c.req.query("q"))) });
});

/** The same as cards, without their songs. */
graphRoutes.get("/catalogue/playlists/search", async (c) => {
  return c.json({ playlists: await musicGraph.searchPlaylists(valid(z.string().min(1).max(200), c.req.query("q"))) });
});

graphRoutes.get("/catalogue/playlists/:id", async (c) => {
  return c.json({ playlist: await musicGraph.catalogPlaylist(valid(numericId, c.req.param("id"))) });
});

graphRoutes.get("/catalogue/artists/:id/playlists", async (c) => {
  return c.json({ playlists: await musicGraph.catalogArtistPlaylists(valid(numericId, c.req.param("id"))) });
});

graphRoutes.get("/catalogue/albums/:id", async (c) => {
  return c.json({ album: await inTurn(c.req.query("later"), () => musicGraph.catalogAlbum(valid(numericId, c.req.param("id")))) });
});

graphRoutes.get("/catalogue/artists/:id", async (c) => {
  return c.json(await musicGraph.catalogArtist(valid(numericId, c.req.param("id"))));
});

/** Whose the releases on this page are, when several artists share the name. Null: not known yet, and only asked for what is known. */
graphRoutes.get("/catalogue/artists/:id/groups", async (c) => {
  return c.json({ groups: await musicGraph.catalogGroups(valid(numericId, c.req.param("id")), c.req.query("known") === "1") });
});

/** Whose pages and albums go into the lasting copy, the most important first. */
graphRoutes.post("/catalogue/copy", async (c) => {
  const { artists } = valid(z.object({ artists: z.array(z.object({ name: z.string().min(1).max(300), id: numericId.nullish() })).min(1).max(8000) }), await bodyOf(c));
  wantArtists(artists);
  return c.json(copyState());
});
graphRoutes.get("/catalogue/copy", (c) => c.json(copyState()));

/** Who goes with an artist. Their records say which one of that name it is. */
graphRoutes.post("/catalogue/artists/similar", async (c) => {
  const { name, titles } = valid(z.object({ name: z.string().min(1).max(500), titles: z.array(z.string().max(500)).min(1).max(600) }), await bodyOf(c));
  return c.json({ names: await similarTo(name, titles) });
});

graphRoutes.get("/catalogue/artists/:id/top", async (c) => {
  return c.json({ tracks: await inTurn(c.req.query("later"), () => musicGraph.catalogTop(valid(numericId, c.req.param("id")))) });
});

graphRoutes.get("/catalogue/album", async (c) => {
  const query = valid(z.object({ artist: z.string().min(1).max(500), title: z.string().min(1).max(500) }), c.req.query());
  return c.json({ album: await musicGraph.findCatalogAlbum(query.artist, query.title) });
});

/** Many at once, for mixes and artist grids. One that fails does not spoil the rest. */
graphRoutes.post("/catalogue/tracks/find", async (c) => {
  const { items } = valid(z.object({
    items: z.array(z.object({
      artist: z.string().min(1).max(500),
      title: z.string().min(1).max(500),
      duration_ms: z.number().int().positive().nullish(),
    })).min(1).max(100),
  }), await bodyOf(c));
  const find = () => Promise.all(items.map((item) => musicGraph.findCatalogTrack(item.artist, item.title, item.duration_ms ?? undefined).catch(() => null)));
  const tracks = await (items.length > MANY ? unhurried(find) : find());
  return c.json({ tracks });
});

graphRoutes.post("/catalogue/artists/find", async (c) => {
  const { names } = valid(z.object({ names: z.array(z.string().min(1).max(500)).min(1).max(100) }), await bodyOf(c));
  const find = () => Promise.all(names.map((name) => musicGraph.findCatalogArtist(name).catch(() => null)));
  return c.json({ artists: await (names.length > MANY ? unhurried(find) : find()) });
});

graphRoutes.get("/catalogue/track", async (c) => {
  const query = valid(z.object({
    artist: z.string().min(1).max(500),
    title: z.string().min(1).max(500),
    duration_ms: z.coerce.number().int().positive().optional().catch(undefined),
  }), c.req.query());
  return c.json({ track: await musicGraph.findCatalogTrack(query.artist, query.title, query.duration_ms) });
});
