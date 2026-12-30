/**
 * Decides whether a file someone shares is the recording that was asked for.
 *
 * Soulseek only knows filenames, so a search for one song also returns its
 * remixes, live takes, radio edits, covers and mashups. Three things settle it:
 *   1. what the name says (version words, other artists, leftover words)
 *   2. how long the file is, compared with the wanted recording
 *   3. how good the file is
 */

export type VersionTag =
  | "live"
  | "remix"
  | "mix"
  | "mashup"
  | "edit"
  | "extended"
  | "acoustic"
  | "demo"
  | "instrumental"
  | "karaoke"
  | "cover"
  | "tempo"
  | "rerecorded"
  | "session"
  | "orchestral"
  | "alternate"
  | "commentary";

export interface WantedTrack {
  artist: string;
  title: string;
  album?: string;
  durationMs?: number;
  format?: "mp3";
}

export type MatchVerdict = "sure" | "likely" | "reject";

export interface FileVerdict {
  verdict: MatchVerdict;
  /** 0-100, only meaningful for comparing files that were not rejected. */
  score: number;
  /** Machine-readable, for example "version:live" or "length:off_by_95s". */
  reasons: string[];
  durationDiffSeconds: number | null;
}

export interface JudgedFile {
  filename: string;
  size: number;
  extension: string;
  lengthSeconds?: number;
  bitRate?: number;
  bitDepth?: number;
  sampleRate?: number;
}

/**
 * Order matters only for readability. Patterns run on folded text: lowercase,
 * no accents, punctuation turned into single spaces.
 */
const TAG_PATTERNS: Array<[VersionTag, RegExp]> = [
  ["live", /\b(live|livesession|concert|unplugged|en vivo|ao vivo|en directo|dal vivo|soundboard|audience recording|bootleg live|mtv unplugged)\b/],
  ["session", /\b(sessions?|bbc|peel|kexp|black sessions?|maida vale|tiny desk|lounge)\b/],
  ["remix", /\b(remix(es|ed)?|rmx|rework(ed)?|re ?edit|refix|bootleg|vip mix|flip|dubstep|nightcore)\b/],
  ["mashup", /\b(mash ?ups?|vs|versus|megamix|medley|mixed by|dj mix|continuous mix|transition)\b/],
  ["edit", /\b(radio edit|radio mix|radio version|single edit|edit|edited|short version|version courte|cut ?down)\b/],
  ["extended", /\b(extended|12 ?(inch|in|mix|version)|maxi|long version|full length mix|club (mix|version|edit)|dub( mix)?)\b/],
  ["acoustic", /\b(acoustic|acustico|acoustique|stripped|piano version|solo piano)\b/],
  ["demo", /\b(demos?|rough mix|early version|work in progress|unfinished|rehearsal|outtakes?)\b/],
  ["instrumental", /\b(instrumentals?|inst|backing track|no vocals?|a ?cappella|acapella|stems?|multitracks?)\b/],
  ["karaoke", /\b(karaoke|karoke|sing ?along|singalong|car aoke|made famous by|in the style of|originally performed by|minus one)\b/],
  ["cover", /\b(covers?|tribute|written by|org(inally)? by|performed by|8 ?bit|lullaby|music ?box|ringtone)\b/],
  ["tempo", /\b(sped ?up|speed ?up|slowed|reverb|chopped|screwed|daycore|432 ?hz|8d( audio)?)\b/],
  ["rerecorded", /\b(re ?record(ed|ing)|taylors version|new version|newly recorded)\b/],
  ["orchestral", /\b(orchestral|symphonic version|strings version|string quartet)\b/],
  ["alternate", /\b(alternat(e|ive) (version|take|mix)|alt (version|take|mix)|take \d+|surround|5 1|dts)\b/],
  ["commentary", /\b(commentary|interview|audiobook|spoken|podcast|skit)\b/],
];

/** "Monster Mix", "Moody Mix": a named mix, unless it is one of the plain ones. */
const NAMED_MIX = /\b(?!(?:original|album|stereo|mono|main|single|standard|lp|full)\b)([a-z0-9]+) mix\b/;
const PLAIN_VERSION =
  /\b(original|album|lp|single|stereo|mono|main|standard|studio|explicit|clean|uncensored)( (mix|version|edit|mono|stereo))?\b/g;

/** Labels that describe how long a recording is. A matching length settles them. */
const LENGTH_TAGS = new Set<VersionTag>(["edit", "extended", "mix"]);

const NEUTRAL_WORDS = new Set([
  "a", "an", "and", "the", "of", "by", "feat", "ft", "featuring", "with", "from", "ost", "soundtrack",
  "remaster", "remastered", "remasterd", "digital", "digitally", "deluxe", "edition", "expanded",
  "anniversary", "bonus", "track", "disc", "disk", "cd", "side", "vol", "volume", "part", "pt",
  "original", "album", "version", "lp", "ep", "single", "stereo", "mono", "main", "mix", "standard",
  "studio", "explicit", "clean", "uncensored", "official", "video", "audio", "music", "lyrics", "lyric",
  "hd", "hq", "4k", "flac", "mp3", "web", "vinyl", "rip", "kbps", "bpm", "various", "artists", "va",
  "copy", "no", "nr", "th", "year", "new", "hit", "hits", "best",
]);

export const LOSSLESS = new Set([".flac", ".alac", ".ape", ".wav", ".aiff", ".aif", ".wv"]);

export function fold(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’‘`´]/g, "")
    .replace(/&/g, " and ")
    .replace(/\+/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function words(input: string): string[] {
  const folded = fold(input);
  return folded ? folded.split(" ") : [];
}

export function versionTags(input: string): Set<VersionTag> {
  const text = fold(input);
  const tags = new Set<VersionTag>();
  for (const [tag, pattern] of TAG_PATTERNS) if (pattern.test(text)) tags.add(tag);
  if (NAMED_MIX.test(text.replace(PLAIN_VERSION, " "))) tags.add("mix");
  // "Club Mix" and "Radio Mix" are about length, not about another producer.
  if ((tags.has("edit") || tags.has("extended")) && tags.has("mix")) tags.delete("mix");
  // "BBC Live Session" is one thing, not two.
  if (tags.has("live")) tags.delete("session");
  return tags;
}

export interface ParsedTitle {
  /** The song's own name, without version notes: "Heroes" for "Heroes - 2017 Remaster". */
  core: string;
  /** The version notes that were taken off, joined. */
  qualifier: string;
  tags: Set<VersionTag>;
}

const QUALIFIER_HINT =
  /\b(remaster(ed)?|version|mix|edit|remix|live|acoustic|demo|instrumental|feat|ft|featuring|with|bonus|mono|stereo|session|sessions|unplugged|deluxe|anniversary|explicit|radio|extended|from|original|soundtrack|ost|reprise|take|karaoke|cover|dub|rework|vip|recorded|re recorded|sped up|slowed|orchestral|alternate|interlude|single|album|at)\b/;

/** Split "Title (note) - note" into the title and its notes. */
export function parseTitle(title: string): ParsedTitle {
  let core = title.trim();
  const notes: string[] = [];

  // Bracketed parts that say something about the version, wherever they are.
  core = core.replace(/[\(\[\{]([^\)\]\}]*)[\)\]\}]/g, (whole, inner: string, offset: number) => {
    if (offset === 0 || !QUALIFIER_HINT.test(fold(inner))) return whole;
    notes.push(inner);
    return " ";
  });

  // Spotify writes "Title - 2011 Remaster". Take trailing parts off one by one.
  let parts = core.split(/\s+[-–—]\s+/);
  while (parts.length > 1 && QUALIFIER_HINT.test(fold(parts[parts.length - 1]!))) {
    notes.unshift(parts.pop()!);
  }
  core = parts.join(" - ").replace(/\s+/g, " ").trim();

  // "Title feat. Someone" without brackets.
  const feat = core.match(/^(.+?)\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
  if (feat) {
    core = feat[1]!;
    notes.push(`feat ${feat[2]}`);
  }

  const cleaned = core.replace(/[\s\-–—,]+$/, "");
  const qualifier = notes.join(" ").trim();
  return { core: cleaned || title.trim(), qualifier, tags: versionTags(qualifier) };
}

/** Remove one run of `needle` words from `haystack`; null when it is not there. */
function without(haystack: string[], needle: string[]): string[] | null {
  if (needle.length === 0) return haystack;
  outer: for (let start = haystack.length - needle.length; start >= 0; start--) {
    for (let i = 0; i < needle.length; i++) if (haystack[start + i] !== needle[i]) continue outer;
    return [...haystack.slice(0, start), "|", ...haystack.slice(start + needle.length)];
  }
  return null;
}

function withoutAll(haystack: string[], needle: string[]): string[] {
  let current = haystack;
  for (let guard = 0; guard < 4 && needle.length > 0; guard++) {
    const next = without(current, needle);
    if (!next) break;
    current = next;
  }
  return current;
}

/** The first credited artist: "A, B" and "A feat. B" both give "A". */
export function primaryArtist(artist: string): string {
  const first = artist.split(/\s*(?:;|\/|,|\bfeat\.?\s|\bft\.?\s|\bfeaturing\b)\s*/i)[0]?.trim();
  return first || artist.trim();
}

function artistForms(artist: string): string[][] {
  const forms = [artist, primaryArtist(artist)];
  const out: string[][] = [];
  for (const form of forms) {
    const w = words(form);
    if (w.length === 0) continue;
    out.push(w);
    if (w[0] === "the" && w.length > 1) out.push(w.slice(1));
  }
  return out.sort((a, b) => b.length - a.length);
}

function pathParts(filename: string): { stem: string; folders: string[] } {
  const parts = filename.replace(/\\/g, "/").split("/").filter(Boolean);
  const base = parts.pop() ?? "";
  return { stem: base.replace(/\.[a-z0-9]{2,5}$/i, ""), folders: parts };
}

/** Average bitrate in kbps, from the peer or worked out from size and length. */
export function effectiveBitrate(file: JudgedFile): number | null {
  if (file.bitRate && file.bitRate > 0) return file.bitRate;
  if (file.lengthSeconds && file.lengthSeconds > 0) return Math.round((file.size * 8) / file.lengthSeconds / 1000);
  return null;
}

export type QualityTier = "lossless" | "high" | "ok" | "low";

export function qualityTier(file: JudgedFile): QualityTier {
  const kbps = effectiveBitrate(file);
  if (LOSSLESS.has(file.extension)) {
    // A "FLAC" this small is a broken or truncated file.
    return kbps !== null && kbps < 250 ? "low" : "lossless";
  }
  // Half the size gives the same quality in the newer formats.
  const efficient = [".m4a", ".aac", ".ogg", ".opus"].includes(file.extension);
  if (kbps === null) return "ok";
  if (kbps >= (efficient ? 190 : 240)) return "high";
  if (kbps >= (efficient ? 120 : 185)) return "ok";
  return "low";
}

export const QUALITY_POINTS: Record<QualityTier, number> = { lossless: 30, high: 22, ok: 8, low: 0 };

/** Seconds of difference that still count as the same recording. */
const SAME_LENGTH = 3;
const CLOSE_LENGTH = 8;

export function judgeTrackFile(file: JudgedFile, wanted: WantedTrack): FileVerdict {
  const reasons: string[] = [];
  const want = parseTitle(wanted.title);
  const { stem, folders } = pathParts(file.filename);

  const diff =
    wanted.durationMs && file.lengthSeconds
      ? Math.abs(file.lengthSeconds - wanted.durationMs / 1000)
      : null;
  const reject = (reason: string): FileVerdict => ({
    verdict: "reject",
    score: 0,
    reasons: [reason, ...reasons],
    durationDiffSeconds: diff === null ? null : Math.round(diff),
  });

  // --- 1. Is this song in the filename at all?
  const coreWords = words(want.core);
  if (coreWords.length === 0) return reject("title:empty");
  let stemWords = words(stem);
  const artists = artistForms(wanted.artist);
  const albumWords = words(parseTitle(wanted.album ?? "").core);

  // Take the artist off first when it leads the name, so that a song named
  // after its artist ("Black Sabbath - Black Sabbath") keeps its title.
  const titleSpans = (list: string[]) => without(list, coreWords);
  let rest = titleSpans(stemWords);
  if (!rest) {
    // "Dont Stop" against "Don't  Stop (Thinkin')": compare without spaces.
    const joined = stemWords.join("");
    const needle = coreWords.join("");
    if (needle.length >= 6 && joined.includes(needle)) rest = words(stem.toLowerCase()).filter((w) => !coreWords.includes(w));
    else return reject("title:not_in_name");
  }
  for (const form of artists) rest = withoutAll(rest, form);
  if (albumWords.length > 0) rest = withoutAll(rest, albumWords);

  // --- 2. Is it by this artist?
  const pathText = ` ${fold([...folders, stem].join(" / "))} `;
  const byArtist = artists.some((form) => pathText.includes(` ${form.join(" ")} `));
  if (!byArtist) reasons.push("artist:not_in_path");

  // --- 3. Which version does the name say it is?
  const fileTags = versionTags(rest.join(" ").replace(/\|/g, " "));
  const wantedTags = want.tags;
  const sameLength = diff !== null && diff <= SAME_LENGTH;
  const nearLength = diff !== null && diff <= CLOSE_LENGTH;
  let doubt = 0;
  let labelled = false;
  if (/\bclean\b/.test(rest.join(" ")) && !/\bclean\b/.test(fold(wanted.title))) {
    labelled = true;
    reasons.push("label:clean");
  }

  for (const tag of fileTags) {
    if (wantedTags.has(tag)) continue;
    // "Radio Edit" of the exact length we want is simply that recording.
    if (LENGTH_TAGS.has(tag) && sameLength) {
      reasons.push(`label:${tag}`);
      // Same length, but possibly censored, or another producer's mix.
      labelled = true;
      if (tag === "mix") doubt += 1;
      continue;
    }
    // A remix is also a mix; "Session" is acceptable when live was asked for.
    if (tag === "mix" && wantedTags.has("remix")) continue;
    if (tag === "session" && wantedTags.has("live")) continue;
    if (tag === "edit" && wantedTags.has("remix") && nearLength) continue;
    return reject(`version:${tag}`);
  }

  // The folder can tell too ("Live at Wembley", "The Remixes"), but folder
  // names mislead more often, so a matching length overrules them.
  const nearFolders = folders.slice(-2).map((folder) => {
    let w = words(folder);
    for (const form of artists) w = withoutAll(w, form);
    if (albumWords.length > 0) w = withoutAll(w, albumWords);
    return withoutAll(w, coreWords).join(" ").replace(/\|/g, " ");
  });
  const folderText = nearFolders.join(" ");
  const folderTags = versionTags(folderText);
  const datedFolder = folders.slice(-2).some((f) => /\b(19|20)\d\d[-_. ](0\d|1[0-2])[-_. ]([0-2]\d|3[01])\b/.test(f));
  for (const tag of folderTags) {
    if (wantedTags.has(tag) || LENGTH_TAGS.has(tag) || tag === "session") continue;
    if (tag === "mashup" || tag === "alternate" || tag === "cover") continue;
    if (!sameLength) return reject(`folder:${tag}`);
    doubt += 1;
    reasons.push(`folder:${tag}`);
  }
  if (datedFolder && !wantedTags.has("live")) {
    if (!sameLength) return reject("folder:dated_recording");
    doubt += 1;
    reasons.push("folder:dated_recording");
  }

  // When a special version was asked for, the file has to be that one.
  const saysVersion = new Set([...fileTags, ...folderTags]);
  const albumText = albumWords.join(" ");
  const inAlbum = albumText.length > 0 && pathText.includes(` ${albumText} `);
  for (const tag of wantedTags) {
    if (LENGTH_TAGS.has(tag)) {
      if (!nearLength && !fileTags.has(tag)) return reject(`missing:${tag}`);
      continue;
    }
    if (saysVersion.has(tag)) continue;
    if (tag === "session" && saysVersion.has("live")) continue;
    if (sameLength && inAlbum) continue;
    return reject(`missing:${tag}`);
  }
  if (wantedTags.has("remix") || (wantedTags.has("mix") && !sameLength)) {
    // Another remixer's version is not the wanted one.
    const names = words(want.qualifier).filter(
      (w) => w.length > 1 && !NEUTRAL_WORDS.has(w) && !/^(remix|remixed|rmx|rework|edit|extended|radio|club|vip|re|\d{4})$/.test(w)
    );
    const have = new Set(stemWords);
    if (names.length > 0 && names.filter((n) => have.has(n)).length / names.length < 0.5) return reject("missing:remixer");
  }

  // --- 4. Length
  let score = 0;
  if (diff !== null) {
    const difference = Math.round(diff);
    if (diff > CLOSE_LENGTH) return reject(`length:off_by_${difference}s`);
    if (diff <= 1.5) score += 30;
    else if (diff <= SAME_LENGTH) score += 26;
    else {
      score += 10;
      doubt += 1;
      reasons.push(`length:off_by_${difference}s`);
    }
  } else {
    doubt += 1;
    reasons.push(file.lengthSeconds ? "length:wanted_unknown" : "length:not_reported");
    if (file.lengthSeconds !== undefined && file.lengthSeconds < 45) return reject("length:snippet");
  }

  // --- 5. Words nobody asked for ("Children Should Be Dancing")
  const wantedExtra = new Set([...words(want.qualifier), ...words(wanted.artist), ...words(wanted.album ?? "")]);
  const extra = rest.filter(
    (w) => w !== "|" && w.length > 1 && !/^\d+$/.test(w) && !/^[a-h]\d{1,2}$/.test(w) && !/^cd\d+$/.test(w) &&
      !NEUTRAL_WORDS.has(w) && !wantedExtra.has(w)
  );
  if (extra.length > 0 && !sameLength) {
    if (extra.length >= 2) return reject("title:other_words");
    doubt += 1;
    reasons.push("title:extra_word");
  } else if (extra.length > 3) {
    doubt += 1;
    reasons.push("title:extra_words");
  }

  if (!byArtist) {
    // Without the artist anywhere, only the album folder can vouch for it.
    if (!inAlbum && !sameLength) return reject("artist:not_in_path");
    doubt += 1;
  }

  // --- 6. Where it comes from and how good it is
  if (inAlbum) {
    score += 14;
    reasons.push("album:match");
  }
  if (byArtist) score += 10;
  score -= doubt * 8;
  if (labelled) score -= 12;

  const tier = qualityTier(file);
  score += QUALITY_POINTS[tier];
  reasons.push(`quality:${tier}`);

  const sure = doubt === 0 && sameLength && byArtist && (tier === "lossless" || tier === "high");
  return {
    verdict: sure ? "sure" : "likely",
    score: Math.max(1, Math.min(100, Math.round(score + 16))),
    reasons,
    durationDiffSeconds: diff === null ? null : Math.round(diff),
  };
}

// --- Whole releases ---------------------------------------------------------

export interface WantedRelease {
  artist: string;
  title: string;
  trackCount?: number;
  /** Any tracks whose length is known. They do not have to be the full list. */
  tracks?: Array<{ title: string; durationMs?: number }>;
}

export interface ReleaseVerdict {
  verdict: MatchVerdict;
  score: number;
  reasons: string[];
  matchedTracks: number | null;
}

const RELEASE_REJECT = new Set<VersionTag>([
  "live", "remix", "mashup", "acoustic", "demo", "instrumental", "karaoke", "cover", "tempo", "commentary", "orchestral",
]);

export function judgeRelease(folder: string, audio: JudgedFile[], wanted: WantedRelease): ReleaseVerdict {
  const reasons: string[] = [];
  const reject = (reason: string): ReleaseVerdict => ({ verdict: "reject", score: 0, reasons: [reason, ...reasons], matchedTracks: null });
  if (audio.length === 0) return reject("release:no_audio");

  const want = parseTitle(wanted.title);
  const titleWords = words(want.core);
  const artists = artistForms(wanted.artist);
  const folders = folder.replace(/\\/g, "/").split("/").filter(Boolean);
  const near = folders.slice(-3);
  let doubt = 0;

  const nearText = ` ${near.map(fold).join(" | ")} `;
  const nameText = ` ${audio.slice(0, 3).map((f) => fold(pathParts(f.filename).stem)).join(" | ")} `;
  const titled = titleWords.length > 0 && (nearText.includes(` ${titleWords.join(" ")} `) || nameText.includes(` ${titleWords.join(" ")} `));
  if (!titled) return reject("release:other_title");
  const all = ` ${folders.map(fold).join(" | ")} ${nameText} `;
  if (!artists.some((form) => all.includes(` ${form.join(" ")} `))) {
    doubt += 1;
    reasons.push("artist:not_in_path");
  }

  const leftovers = near.map((part) => {
    let w = words(part);
    for (const form of artists) w = withoutAll(w, form);
    return withoutAll(w, titleWords).join(" ").replace(/\|/g, " ");
  }).slice(-2).join(" ");
  for (const tag of versionTags(leftovers)) {
    if (want.tags.has(tag) || !RELEASE_REJECT.has(tag)) continue;
    return reject(`release:${tag}`);
  }

  // Known tracks have to be there, at the right length.
  let score = 20;
  let matchedTracks: number | null = null;
  const known = (wanted.tracks ?? []).filter((t) => t.title);
  if (known.length > 0) {
    matchedTracks = 0;
    for (const track of known) {
      const hit = audio.some((file) => {
        const verdict = judgeTrackFile(file, { artist: wanted.artist, title: track.title, album: wanted.title, durationMs: track.durationMs });
        return verdict.verdict !== "reject";
      });
      if (hit) matchedTracks += 1;
    }
    const share = matchedTracks / known.length;
    if (share < 0.5) return reject("release:tracks_do_not_match");
    if (share < 1) {
      doubt += 1;
      reasons.push(`release:${known.length - matchedTracks}_tracks_differ`);
    }
    score += Math.round(share * 20);
  }

  if (wanted.trackCount && wanted.trackCount > 0) {
    const share = audio.length / wanted.trackCount;
    if (share < 0.7) return reject(`release:incomplete_${audio.length}_of_${wanted.trackCount}`);
    if (share < 1) {
      doubt += 1;
      reasons.push(`release:has_${audio.length}_of_${wanted.trackCount}`);
      score += 5;
    } else {
      // Two rips in one folder, or a whole discography.
      if (share > 2.2 && audio.length - wanted.trackCount > 12) {
        doubt += 1;
        reasons.push("release:more_tracks_than_expected");
      }
      score += 15;
    }
  } else if (known.length === 0) {
    doubt += 1;
    reasons.push("release:track_count_unknown");
  }

  const tiers = audio.map(qualityTier);
  const worst: QualityTier = tiers.includes("low") ? "low" : tiers.includes("ok") ? "ok" : tiers.includes("high") ? "high" : "lossless";
  score += QUALITY_POINTS[worst];
  reasons.push(`quality:${worst}`);
  score -= doubt * 8;

  const sure = doubt === 0 && (worst === "lossless" || worst === "high");
  return { verdict: sure ? "sure" : "likely", score: Math.max(1, Math.min(100, score)), reasons, matchedTracks };
}

// --- What to type into Soulseek ----------------------------------------------

/**
 * Soulseek needs every word of a query to be in the path, so notes such as
 * "2011 Remaster" or "feat. X" hide good files. Ask for the bare song.
 */
export function trackQueries(wanted: WantedTrack): string[] {
  const { core, qualifier, tags } = parseTitle(wanted.title);
  const artist = primaryArtist(wanted.artist);
  // "d'oro" is two words to Soulseek, and "doro" none. The short one in front only gets in the way.
  const simple = (value: string) => value.replace(/(?<!\p{L})\p{L}{1,2}['’‘`´](?=\p{L}{3})/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const song = simple(core);
  let special = "";
  if (tags.has("remix") || tags.has("mix")) {
    special = words(qualifier).filter((w) => !NEUTRAL_WORDS.has(w) && !/^\d{4}$/.test(w)).slice(0, 4).join(" ");
  } else if (tags.size > 0) {
    special = [...tags].map((tag) => (tag === "edit" ? "" : tag)).filter(Boolean).slice(0, 1).join(" ");
  }
  const base = `${simple(artist)} ${song}`.trim();
  const queries = special ? [`${base} ${special}`, base] : [base, `${base} ${wanted.format ?? "flac"}`];
  const album = simple(parseTitle(wanted.album ?? "").core);
  // Some artist names are blocked in Soulseek searches; the album gets around it.
  if (album && fold(album) !== fold(song)) queries.push(`${album} ${song}`);
  return [...new Set(queries.map((q) => q.replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 3);
}
