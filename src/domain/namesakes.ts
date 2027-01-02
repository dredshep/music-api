/**
 * Artists who share a name. The open catalogue often keeps all of them under one
 * number: a dozen different "Exotica" were one page. MusicBrainz keeps them apart, so
 * its discographies say whose a release is. What MusicBrainz does not know goes with
 * the others by label, guests and songs, and otherwise by style and time.
 */
import { fold, parseTitle } from "./version-match";

export type FiledRelease = {
  id: string; title: string; date: string | null;
  label: string | null;
  /** Deezer's numbers for styles. */
  genres: number[];
  /** The numbers of the others it is by. */
  guests: string[];
  songs: string[];
};
export type Namesake = { mbid: string; note: string | null; releases: Array<{ title: string; year: number | null }> };
export type NameGroup = { mbid: string | null; note: string | null; releases: string[] };

const core = (title: string) => fold(parseTitle(title).core);
const yearOf = (date: string | null) => Number(date?.slice(0, 4)) || null;
const shared = <T>(a: Set<T>, b: Set<T>) => [...a].filter((one) => b.has(one));

/** Words that say nothing about which label it is. "Exótica Records" by Exótica only says that they did it themselves. */
const FIRM = /\b(records?|recordings?|recordz|music|musik|productions?|digital|entertainment|label|llc|ltd|limited|gmbh|inc|handels|division|group)\b/g;
const NO_LABEL = /^(|independent|unknown|self released|none|no label|nodolabel)$/;
const plainLabel = (label: string | null) => fold(label ?? "").replace(FIRM, " ").replace(/\s+/g, " ").trim() || fold(label ?? "");
const namedAfter = (label: string | null, name: string) => plainLabel(label) === fold(name);
const labelOf = (label: string | null, name: string) => (NO_LABEL.test(plainLabel(label)) || namedAfter(label, name) ? null : plainLabel(label));
const NO_SONG = /^(|intro|outro|interlude|prelude|prologue|epilogue|untitled|instrumental|bonus track|live|track \d+|[\d ]+)$/;

/** Styles that one artist can well move between. Anything else next to each other is two artists, when the name is known to be shared. */
const [POP, RAP, ROCK, DANCE, RNB, ALTERNATIVE, ELECTRO, FOLK, METAL, SOUL] = [132, 116, 152, 113, 165, 85, 106, 466, 464, 169];
const CLOSE = new Set([[ROCK, METAL], [ROCK, ALTERNATIVE], [POP, ALTERNATIVE], [ELECTRO, ALTERNATIVE], [FOLK, ALTERNATIVE], [POP, ELECTRO], [POP, DANCE], [ELECTRO, DANCE], [POP, RNB], [RNB, RAP], [RNB, SOUL]].flatMap(([a, b]) => [`${a}-${b}`, `${b}-${a}`]));
/** The large styles, without their own sub-styles, which Deezer also lists. */
const LARGE = new Set([POP, RAP, 122, ROCK, DANCE, RNB, ALTERNATIVE, ELECTRO, FOLK, 144, 129, 67, 98, METAL, 173, SOUL, 153, 71, 197, 75, 2, 16, 81, 95]);
const ASIAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

type Part = { rows: FiledRelease[]; mbid: string | null; /** Put out by themselves. */ alone: boolean; labels: Set<string>; guests: Set<string>; songs: Set<string>; genres: Set<number>; years: number[]; asian: boolean };

function partOf(row: FiledRelease, name: string, mbid: string | null): Part {
  const label = labelOf(row.label, name);
  const year = yearOf(row.date);
  return {
    rows: [row], mbid, alone: !label && namedAfter(row.label, name), labels: new Set(label ? [label] : []), guests: new Set(row.guests),
    songs: new Set([row.title, ...row.songs].map(core).filter((song) => !NO_SONG.test(song) && song !== fold(name))),
    genres: new Set(row.genres.filter((genre) => LARGE.has(genre))), years: year ? [year] : [], asian: ASIAN.test(row.title) || ASIAN.test(row.label ?? ""),
  };
}
function join(into: Part, from: Part) {
  into.rows.push(...from.rows);
  into.mbid ??= from.mbid;
  for (const key of ["labels", "guests", "songs", "genres"] as const) for (const one of from[key]) (into[key] as Set<unknown>).add(one);
  into.years.push(...from.years);
  into.asian ||= from.asian;
  into.alone ||= from.alone;
}

/** Whose release this is by MusicBrainz, when only one of them has it. */
function ownerOf(row: FiledRelease, name: string, namesakes: Namesake[]): string | null {
  const title = core(row.title);
  const year = yearOf(row.date);
  // What came out here years before it came out there is another record. Here it can be years late.
  const fits = namesakes.flatMap(({ mbid, releases }) => {
    const gaps = releases.filter((release) => core(release.title) === title).map((release) => (year && release.year ? year - release.year : 0)).filter((gap) => gap >= -1);
    return gaps.length ? [{ mbid, gap: Math.min(...gaps.map(Math.abs)) }] : [];
  }).sort((a, b) => a.gap - b.gap);
  const [best, next] = fits;
  if (!best || (next && next.gap - best.gap < 2)) return null;
  // Everybody has an album with their own name.
  return title === fold(name) && best.gap > 1 ? null : best.mbid;
}

/** One title in common with a stranger happens. Their label says more, when the other releases on it are somebody else's. */
function trustLabels(rows: FiledRelease[], owners: Array<string | null>, name: string) {
  return owners.map((owner, at) => {
    const label = labelOf(rows[at]!.label, name);
    if (!owner || !label) return owner;
    const counts = new Map<string, number>();
    rows.forEach((row, other) => { if (owners[other] && labelOf(row.label, name) === label) counts.set(owners[other]!, (counts.get(owners[other]!) ?? 0) + 1); });
    const [most, count] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
    return most !== owner && count >= 3 * counts.get(owner)! ? most : owner;
  });
}

const apart = (a: Part, b: Part) => a.mbid !== null && b.mbid !== null && a.mbid !== b.mbid;
/** They have something in common that two strangers would not have. */
function tied(a: Part, b: Part) {
  if (shared(a.labels, b.labels).length || shared(a.guests, b.guests).length) return true;
  if (a.alone && b.alone && closeStyle(a, b) && yearsBetween(a, b) <= 1) return true;
  const songs = shared(a.songs, b.songs);
  return songs.length > 1 || songs.some((song) => song.includes(" "));
}
function closeStyle(a: Part, b: Part) {
  if (a.asian !== b.asian) return false;
  // Nothing known about one of them is no reason to part them.
  if (!a.genres.size || !b.genres.size) return true;
  return [...a.genres].some((one) => b.genres.has(one) || [...b.genres].some((other) => CLOSE.has(`${one}-${other}`)));
}
function yearsBetween(a: Part, b: Part) {
  if (!a.years.length || !b.years.length) return 0;
  return Math.max(0, Math.min(...b.years) - Math.max(...a.years), Math.min(...a.years) - Math.max(...b.years));
}

/** Merges what belongs together until nothing does. */
function gather(parts: Part[], belongs: (a: Part, b: Part) => boolean): Part[] {
  const open = [...parts];
  for (let at = 0; at < open.length; at++) {
    for (let other = at + 1; other < open.length; other++) {
      if (apart(open[at]!, open[other]!) || !belongs(open[at]!, open[other]!)) continue;
      join(open[at]!, open[other]!);
      open.splice(other, 1);
      // It knows more now, so the earlier ones get another look.
      other = at;
    }
  }
  return open;
}

/** The parts that go on from this one, in style and in time. */
function partsTogether(main: Part, others: Part[]): Part[] {
  const found = [main];
  for (let at = 0; at < found.length; at++) found.push(...others.filter((part) => !found.includes(part) && !apart(main, part) && closeStyle(main, part) && yearsBetween(found[at]!, part) <= 6));
  return found;
}

/**
 * The releases of one page, by artist, the largest group first. Without namesakes
 * there is one group: a name that only one artist has is never taken apart.
 */
export function splitByArtist(name: string, releases: FiledRelease[], namesakes: Namesake[]): NameGroup[] {
  const whole: NameGroup = { mbid: namesakes.length === 1 ? namesakes[0]!.mbid : null, note: null, releases: releases.map((row) => row.id) };
  if (namesakes.length < 2 || releases.length < 2) return [whole];
  const owners = trustLabels(releases, releases.map((row) => ownerOf(row, name, namesakes)), name);
  const first = releases.map((row, at) => partOf(row, name, owners[at]!));
  // Those with an owner come first, so that the rest goes to them.
  first.sort((a, b) => Number(b.mbid !== null) - Number(a.mbid !== null));
  let parts = gather(gather(first, (a, b) => a.mbid !== null && a.mbid === b.mbid), tied);
  const size = (part: Part) => part.rows.length;
  parts.sort((a, b) => size(b) - size(a));
  const main = parts[0]!;
  // With one known artist on the page, a new label is only a new label, as long as style and time go on from there.
  const same = partsTogether(main, parts.slice(1));
  const strangers = parts.length - same.length;
  // With two of them, or when much of the page does not fit, the next stranger is likely a third one.
  const mixed = new Set(parts.flatMap((part) => part.mbid ?? [])).size > 1 || strangers > 1 || (strangers > 0 && size(main) * 2 < releases.length);
  if (!mixed) {
    parts = parts.filter((part) => part === main || !same.includes(part));
    for (const part of same) if (part !== main) join(main, part);
  }
  const notes = new Map(namesakes.map((one) => [one.mbid, one.note]));
  return parts.sort((a, b) => size(b) - size(a)).map((part) => ({ mbid: part.mbid, note: part.mbid ? notes.get(part.mbid) ?? null : null, releases: part.rows.map((row) => row.id) }));
}
