/**
 * Lyrics from Genius, for songs that LRCLIB does not have. They never have times.
 *
 * Genius has no way to ask for lyrics, so they are read from the page of the song. Its Cloudflare refuses the
 * `fetch` of Node whatever headers it sends, but not the one of Bun: that is why this is here and not in Music Manager.
 */
import { AppError } from "../middleware/errors";
import { log } from "../middleware/logging";

const SITE = "https://genius.com";
const USER_AGENT = "Shoard/1.0";
const TIMEOUT_MS = 10_000;
/** Refused once: more questions would only make it worse. */
const REST_MS = 30 * 60_000;

export interface GeniusLyrics { artist: string; title: string; url: string; plainLyrics: string }
interface Hit { title: string; artist_names?: string; primary_artist_names?: string; path: string; instrumental?: boolean }

const plain = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/['’‘`´]/g, "").replace(/[&+]/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const artistName = (text: string) => plain(text).replace(/^the /, "");
const credited = (artist: string) => artist.split(/\s*[,;&+/]\s*|\s+(?:feat\.?|ft\.?|featuring|and|x)\s+/i).map(artistName).filter(Boolean);

/** The whole name on one side has to be one of the names on the other: "Sega Bodega" and "Sega Bodega & Vashti Bunyan". */
export function sameArtist(a: string, b: string): boolean {
  const [one, other] = [artistName(a), artistName(b)];
  return Boolean(one && other) && (one === other || credited(a).includes(other) || credited(b).includes(one));
}

const EDITION = /\b(remaster(ed)?|mono|stereo|bonus track|deluxe|explicit|clean|(album|single|original|radio) (version|mix|edit)|feat|ft|featuring|with)\b/i;
const OTHER_WORDS = /\b(remix|mix|live|demo|version|edit|translation|traduccion|traduction|ubersetzung|romanized|instrumental|acoustic|cover|snippet)\b/;
const BRACKETS = /[([{]([^)\]}]*)[)\]}]/g;
const core = (title: string) => {
  const parts = title.replace(BRACKETS, (whole, inner: string, at: number) => (at > 0 && EDITION.test(inner) ? " " : whole)).split(/\s+[-–—]\s+/);
  while (parts.length > 1 && EDITION.test(parts.at(-1)!)) parts.pop();
  return plain(parts.join(" ").replace(/\s+(feat\.?|ft\.?|featuring)\s.+$/i, ""));
};
const bare = (title: string) => core(title.replace(BRACKETS, (whole, _inner, at: number) => (at > 0 ? " " : whole)));
/** What stands in brackets can be a subtitle, but also another recording with other words. */
const isOther = (title: string) => [...title.matchAll(BRACKETS)].some((match) => OTHER_WORDS.test(plain(match[1]!)) && !EDITION.test(match[1]!));

/** The same song or nothing: the wrong lyrics are worse than none. */
export function pickHit<T extends Hit>(hits: T[], artist: string, title: string): T | null {
  const theirs = hits.filter((hit) => sameArtist(hit.primary_artist_names || hit.artist_names || "", artist));
  const wanted = core(title);
  if (!wanted) return null;
  return theirs.find((hit) => core(hit.title) === wanted)
    ?? theirs.find((hit) => !isOther(hit.title) && !isOther(title) && bare(hit.title) === bare(title))
    ?? null;
}

const NAMED: Record<string, string> = { quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", amp: "&" };
const decode = (text: string) => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (whole, hex, number, name) =>
  hex ? String.fromCodePoint(parseInt(hex, 16)) : number ? String.fromCodePoint(Number(number)) : NAMED[name.toLowerCase()] ?? whole);
const VOID = new Set(["br", "img", "input", "meta", "link", "hr", "source", "wbr"]);

/** The words are in several boxes, with adverts between them and a heading inside the first one. */
export function lyricsFromPage(html: string): string {
  const first = html.indexOf('data-lyrics-container="true"');
  if (first < 0) return "";
  const out: string[] = [];
  const open: Array<{ tag: string; words: boolean; skip: boolean }> = [];
  const piece = /<(\/?)([a-z][a-z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/gi;
  piece.lastIndex = html.lastIndexOf("<", first);
  for (let match = piece.exec(html); match; match = piece.exec(html)) {
    const { words = false, skip = false } = open.at(-1) ?? {};
    const [, closing, name, attributes = "", text] = match;
    if (text !== undefined) {
      if (words && !skip) out.push(text.replace(/\s*\n\s*/g, " "));
      continue;
    }
    const tag = name!.toLowerCase();
    if (closing) {
      const at = open.findLastIndex((one) => one.tag === tag);
      if (at >= 0) open.length = at;
    } else if (tag === "script" || tag === "style") {
      const end = html.indexOf(`</${tag}>`, piece.lastIndex);
      if (end < 0) break;
      piece.lastIndex = end + tag.length + 3;
    } else if (tag === "br") {
      if (words && !skip) out.push("\n");
    } else if (!VOID.has(tag) && !attributes.endsWith("/")) {
      const box = attributes.includes('data-lyrics-container="true"');
      if (box && out.length) out.push("\n");
      open.push({ tag, words: words || box, skip: skip || attributes.includes('data-exclude-from-selection="true"') });
    }
  }
  const lyrics = decode(out.join("")).split("\n").map((line) => line.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  // "[Instrumental]" is a heading without words.
  return /\p{L}/u.test(lyrics.replace(/\[[^\]]*\]/g, "")) ? lyrics : "";
}

let restUntil = 0;
let line: Promise<unknown> = Promise.resolve();
export const forgetRest = () => { restUntil = 0; };

async function get(address: string): Promise<string | null> {
  if (Date.now() < restUntil) throw new AppError("GENIUS_ERROR", "Genius refused this server a moment ago", 502, true);
  let response: Response;
  let body: string;
  try {
    response = await fetch(address, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await response.text();
  } catch (error) {
    throw new AppError("GENIUS_ERROR", error instanceof Error ? error.message : "Genius did not answer", 502, true);
  }
  if (response.status === 404) return null;
  if (response.status === 403 || response.status === 429) {
    restUntil = Date.now() + REST_MS;
    log("warn", "genius_refused", { status: response.status, challenge: response.headers.get("cf-mitigated") });
  }
  if (!response.ok) throw new AppError("GENIUS_ERROR", `Genius returned ${response.status}`, 502, true);
  return body;
}

async function look(artist: string, title: string): Promise<GeniusLyrics | null> {
  const name = artist.split(/\s*[;]\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0]!.trim();
  const words = title.replace(BRACKETS, (whole, inner: string, at: number) => (at > 0 && EDITION.test(inner) ? " " : whole)).replace(/\s+/g, " ").trim();
  const found = await get(`${SITE}/api/search/song?q=${encodeURIComponent(`${name} ${words}`)}`);
  if (!found) return null;
  let hits: Hit[];
  try {
    const { response } = JSON.parse(found) as { response: { sections: Array<{ hits: Array<{ result: Hit }> }> } };
    hits = response.sections.flatMap((section) => section.hits.map((hit) => hit.result));
  } catch {
    throw new AppError("GENIUS_ERROR", "Genius gave an answer that could not be read", 502, true);
  }
  const hit = pickHit(hits, artist, title);
  const page = hit && !hit.instrumental && /^\/[^/]/.test(hit.path) ? await get(SITE + hit.path) : null;
  // No box at all means that the page is made in another way now. That is not the same as a song without words.
  if (page && !page.includes("data-lyrics-container")) {
    log("warn", "genius_page_changed", { path: hit!.path });
    throw new AppError("GENIUS_ERROR", "The Genius page could not be read", 502, true);
  }
  const plainLyrics = page ? lyricsFromPage(page) : "";
  log("info", "genius_search", { artist, title, hits: hits.length, matched: Boolean(hit), found: Boolean(plainLyrics) });
  return hit && plainLyrics ? { artist: hit.primary_artist_names || hit.artist_names || artist, title: hit.title, url: SITE + hit.path, plainLyrics } : null;
}

/** One song at a time. `null`: Genius does not have it. An error: Genius could not be asked. */
export function findLyrics(artist: string, title: string): Promise<GeniusLyrics | null> {
  const mine = line.then(() => look(artist, title));
  line = mine.catch(() => {});
  return mine;
}
