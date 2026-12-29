import type { SlskdSearchResponse, SlskdFile } from "../types/upstream";
import type { FileKind } from "../types/api";
import { normalizeFileStem, similarityScore } from "./normalization";
import { versionTags } from "./version-match";

export interface CandidateFile {
  filename: string;
  size: number;
  kind: FileKind;
  extension: string;
  /** What the peer reports about the audio. Not every client sends it. */
  lengthSeconds?: number;
  bitRate?: number;
  bitDepth?: number;
  sampleRate?: number;
}

export interface RawCandidate {
  peer: string;
  directory: string;
  files: CandidateFile[];
  uploadSpeed: number;
  freeUploadSlots: boolean;
  queueLength: number;
  /** True when several disc folders were joined into this one. */
  merged?: boolean;
}

const AUDIO_EXTENSIONS = new Set([
  ".flac", ".mp3", ".m4a", ".aac", ".alac", ".ogg", ".opus", ".wav", ".ape",
]);

const LYRICS_EXTENSIONS = new Set([".lrc"]);

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

const SIDECAR_EXTENSIONS = new Set([".cue", ".log", ".nfo"]);

export function classifyFile(filename: string): { kind: FileKind; extension: string } {
  const ext = getExtension(filename);

  if (AUDIO_EXTENSIONS.has(ext)) return { kind: "audio", extension: ext };
  if (LYRICS_EXTENSIONS.has(ext)) return { kind: "lyrics", extension: ext };
  if (IMAGE_EXTENSIONS.has(ext)) return { kind: "image", extension: ext };
  if (ext === ".cue") return { kind: "cue", extension: ext };
  if (ext === ".log") return { kind: "log", extension: ext };
  if (SIDECAR_EXTENSIONS.has(ext)) return { kind: "sidecar", extension: ext };

  if (ext === ".txt") return { kind: "lyrics", extension: ext };

  return { kind: "other", extension: ext };
}

export function getExtension(filename: string): string {
  const lastDot = filename.lastIndexOf(".");
  if (lastDot === -1) return "";
  return filename.slice(lastDot).toLowerCase();
}

export function getParentDirectory(filepath: string): string {
  const normalized = filepath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === -1) return "";
  return normalized.slice(0, lastSlash);
}

export function getFilename(filepath: string): string {
  const normalized = filepath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  return normalized.slice(lastSlash + 1);
}

export function toCandidateFile(file: SlskdFile): CandidateFile {
  const { kind, extension } = classifyFile(getFilename(file.filename));
  return {
    filename: file.filename,
    size: file.size,
    kind,
    extension,
    ...(file.length ? { lengthSeconds: file.length } : {}),
    ...(file.bitRate ? { bitRate: file.bitRate } : {}),
    ...(file.bitDepth ? { bitDepth: file.bitDepth } : {}),
    ...(file.sampleRate ? { sampleRate: file.sampleRate } : {}),
  };
}

export function groupByDirectory(
  responses: SlskdSearchResponse[]
): RawCandidate[] {
  const groups = new Map<string, RawCandidate>();

  for (const response of responses) {
    for (const file of response.files) {
      const dir = getParentDirectory(file.filename);
      const key = `${response.username}::${dir}`;

      let group = groups.get(key);
      if (!group) {
        group = {
          peer: response.username,
          directory: dir,
          files: [],
          uploadSpeed: response.uploadSpeed,
          freeUploadSlots: response.freeUploadSlots > 0,
          queueLength: response.queueLength,
        };
        groups.set(key, group);
      }

      if (group.files.some((f) => f.filename === file.filename)) {
        continue;
      }

      group.files.push(toCandidateFile(file));
    }
  }

  return Array.from(groups.values());
}

export interface CandidateStats {
  audioFileCount: number;
  trackCount: number;
  lrcCount: number;
  matchingLrcCount: number;
  lrcCoverage: number;
  imageCount: number;
  sidecarCount: number;
  totalBytes: number;
  dominantFormat: string;
  audioFormats: string[];
  hasCover: boolean;
}

export function computeStats(files: CandidateFile[]): CandidateStats {
  const audioFiles = files.filter((f) => f.kind === "audio");
  const lrcFiles = files.filter((f) => f.kind === "lyrics" && f.extension === ".lrc");
  const imageFiles = files.filter((f) => f.kind === "image");
  const sidecarFiles = files.filter(
    (f) => f.kind === "cue" || f.kind === "log" || f.kind === "sidecar"
  );

  const formatCounts = new Map<string, number>();
  for (const f of audioFiles) {
    const ext = f.extension.replace(".", "").toUpperCase();
    formatCounts.set(ext, (formatCounts.get(ext) ?? 0) + 1);
  }

  let dominantFormat = "UNKNOWN";
  let maxCount = 0;
  for (const [fmt, count] of formatCounts) {
    if (count > maxCount) {
      dominantFormat = fmt;
      maxCount = count;
    }
  }

  const audioStems = new Set(audioFiles.map((f) => normalizeFileStem(getFilename(f.filename))));
  let matchingLrcCount = 0;
  for (const lrc of lrcFiles) {
    const stem = normalizeFileStem(getFilename(lrc.filename));
    if (audioStems.has(stem)) {
      matchingLrcCount++;
    }
  }

  const lrcCoverage = audioFiles.length > 0 ? matchingLrcCount / audioFiles.length : 0;

  const hasCover = imageFiles.some((f) => {
    const name = getFilename(f.filename).toLowerCase();
    return (
      name.includes("cover") ||
      name.includes("folder") ||
      name.includes("front") ||
      name.includes("album")
    );
  }) || imageFiles.length > 0;

  return {
    audioFileCount: audioFiles.length,
    trackCount: audioFiles.length,
    lrcCount: lrcFiles.length,
    matchingLrcCount,
    lrcCoverage,
    imageCount: imageFiles.length,
    sidecarCount: sidecarFiles.length,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    dominantFormat,
    audioFormats: Array.from(formatCounts.keys()),
    hasCover,
  };
}

export function buildDisplayRelease(
  directory: string,
  artist?: string,
  title?: string
): string {
  // Source lists need to distinguish actual Soulseek editions/directories. The
  // old implementation returned the query (`artist - title`) for every result,
  // making every candidate look identically named.
  const dirName = getFilename(directory) || directory.replace(/\\/g, "/").replace(/\/$/, "");
  if (dirName.trim()) return dirName.trim();
  if (artist && title) return `${artist} - ${title}`;
  return title || artist || "Soulseek source";
}

export function selectDownloadFiles(files: CandidateFile[]): CandidateFile[] {
  const audioFiles = dedupeByFilename(files.filter((f) => f.kind === "audio"));
  const audioStems = new Set(
    audioFiles.map((f) => normalizeFileStem(getFilename(f.filename)))
  );

  const selected: CandidateFile[] = [...audioFiles];
  const seen = new Set(audioFiles.map((f) => f.filename));

  for (const f of files) {
    if (f.kind === "lyrics" && f.extension === ".lrc") {
      const stem = normalizeFileStem(getFilename(f.filename));
      if (audioStems.has(stem) && !seen.has(f.filename)) {
        selected.push(f);
        seen.add(f.filename);
      }
    }
  }

  for (const f of files) {
    if (f.kind === "image" && !seen.has(f.filename)) {
      selected.push(f);
      seen.add(f.filename);
    }
  }

  for (const f of files) {
    if ((f.kind === "cue" || f.kind === "log") && !seen.has(f.filename)) {
      selected.push(f);
      seen.add(f.filename);
    }
  }

  return selected;
}

/**
 * Select only the audio file best matching `trackTitle`, its .lrc sidecar,
 * and one cover image. A candidate that has no plausible title match is
 * rejected instead of silently downloading the first arbitrary file.
 */
export function selectMatchedTrackFiles(
  files: CandidateFile[],
  trackTitle: string,
  chosenFilename?: string | null
): CandidateFile[] {
  const audioFiles = files.filter((f) => f.kind === "audio");
  if (audioFiles.length === 0) return [];

  // The search already compared length, version and quality. Use that file.
  const chosen = chosenFilename ? audioFiles.find((f) => f.filename === chosenFilename) : undefined;
  if (chosen) return withSidecars(chosen, files);

  const normalizedTitle = normalizeFileStem(trackTitle);
  const strippedTitle = normalizedTitle.replace(/^\d+[\s.\-_]+/, "");
  const wantedTags = versionTags(trackTitle);

  let bestFile = audioFiles[0]!;
  let bestScore = -1;

  for (const f of audioFiles) {
    const stem = normalizeFileStem(getFilename(f.filename));
    const stripped = stem.replace(/^\d+[\s.\-_]+/, "");
    let score = 0;

    if (stem === normalizedTitle) {
      score = 100;
    } else if (stripped === strippedTitle) {
      score = 96;
    } else if (stem.includes(normalizedTitle) || normalizedTitle.includes(stem)) {
      score = 75;
    } else if (stripped.includes(strippedTitle) || strippedTitle.includes(stripped)) {
      score = 70;
    } else {
      score = Math.round(similarityScore(stripped, strippedTitle) * 65);
    }

    // "Song (Live)" contains "Song", but it is not the song that was asked for.
    const unwanted = [...versionTags(stripped)].some((tag) => !wantedTags.has(tag));
    if (unwanted && score < 96) score -= 40;

    if (score > bestScore) {
      bestScore = score;
      bestFile = f;
    }
  }

  // Below this level the relation is weak enough that choosing the first file
  // is more dangerous than returning a useful error and trying another source.
  if (bestScore < 45) return [];

  return withSidecars(bestFile, files);
}

/** One audio file with its own .lrc and one cover. */
function withSidecars(audio: CandidateFile, files: CandidateFile[]): CandidateFile[] {
  const selected: CandidateFile[] = [audio];
  const audioStem = normalizeFileStem(getFilename(audio.filename));

  for (const f of files) {
    if (f.kind === "lyrics" && f.extension === ".lrc" && normalizeFileStem(getFilename(f.filename)) === audioStem) {
      selected.push(f);
    }
  }

  const cover = files.find((f) => {
    if (f.kind !== "image") return false;
    const name = getFilename(f.filename).toLowerCase();
    return name.includes("cover") || name.includes("folder") || name.includes("front");
  }) ?? files.find((f) => f.kind === "image");

  if (cover) selected.push(cover);

  return selected;
}

const DISC_FOLDER = /^(cd|disc|disk|lp|vinyl)[\s._-]*\d{1,2}\b/i;

/** Join "Album/CD1" and "Album/CD2" from one person into one release. */
export function mergeDiscFolders(candidates: RawCandidate[]): RawCandidate[] {
  const out: RawCandidate[] = [];
  const byParent = new Map<string, RawCandidate>();
  for (const candidate of candidates) {
    if (!DISC_FOLDER.test(getFilename(candidate.directory))) {
      out.push(candidate);
      continue;
    }
    const parent = getParentDirectory(candidate.directory);
    const key = `${candidate.peer}::${parent}`;
    const existing = byParent.get(key);
    if (existing) {
      existing.files.push(...candidate.files);
      existing.merged = true;
    } else {
      const first = { ...candidate, files: [...candidate.files] };
      byParent.set(key, first);
      out.push(first);
    }
  }
  for (const [key, candidate] of byParent) {
    if (candidate.merged) candidate.directory = key.slice(candidate.peer.length + 2);
  }
  return out;
}

function dedupeByFilename(files: CandidateFile[]): CandidateFile[] {
  const seen = new Set<string>();
  const out: CandidateFile[] = [];
  for (const f of files) {
    if (seen.has(f.filename)) continue;
    seen.add(f.filename);
    out.push(f);
  }
  return out;
}
