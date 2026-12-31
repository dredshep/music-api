/** Whether two names mean the same song, for lyrics: the wrong words are worse than none. */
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
const tidy = (title: string) => title.replace(/\s+/g, " ").trim();

function withoutEdition(title: string) {
  const parts = title.replace(BRACKETS, (whole, inner: string, at: number) => (at > 0 && EDITION.test(inner) ? " " : whole)).split(/\s+[-–—]\s+/);
  while (parts.length > 1 && EDITION.test(parts.at(-1)!)) parts.pop();
  return tidy(parts.join(" - ").replace(/\s+(feat\.?|ft\.?|featuring)\s.+$/i, ""));
}
const withoutBrackets = (title: string) => withoutEdition(title.replace(BRACKETS, (whole, _inner, at: number) => (at > 0 ? " " : whole)));
/** What stands in brackets can be a subtitle, but also another recording with other words. */
const isOther = (title: string) => [...title.matchAll(BRACKETS)].some((match) => OTHER_WORDS.test(plain(match[1]!)) && !EDITION.test(match[1]!));

export function sameTitle(a: string, b: string, how: "exact" | "subtitle" = "subtitle"): boolean {
  const same = (one: string, other: string) => Boolean(plain(one)) && plain(one) === plain(other);
  if (same(withoutEdition(a), withoutEdition(b))) return true;
  return how === "subtitle" && !isOther(a) && !isOther(b) && same(withoutBrackets(a), withoutBrackets(b));
}

/** Lyrics sites find nothing when a title has a word they do not know, so a shorter one is tried after it. */
export function titlesToTry(title: string): string[] {
  const full = withoutEdition(title) || title;
  const short = isOther(title) ? full : withoutBrackets(title) || full;
  return [...new Set([full, short])];
}
