/** Turns raw Soulseek folders into a ranked list for one wanted song or release. */
import { mergeDiscFolders, type RawCandidate } from "./candidates";
import {
  judgeRelease,
  judgeTrackFile,
  effectiveBitrate,
  type MatchVerdict,
  type JudgedFile,
} from "./version-match";
import type { CandidateFile } from "./candidates";

export interface Wanted {
  artist: string;
  title: string;
  releaseType: string;
  album?: string;
  durationMs?: number;
  trackCount?: number;
  tracks?: Array<{ title: string; duration_ms?: number }>;
}

export interface CandidateMatch {
  verdict: MatchVerdict;
  /** How well it fits what was asked, 0-100. */
  fit: number;
  reasons: string[];
  /** Track requests: the one file to fetch. */
  file: string | null;
  length_diff_s: number | null;
  length_s: number | null;
  bitrate_kbps: number | null;
  matched_tracks: number | null;
}

export interface JudgedCandidate {
  raw: RawCandidate;
  match: CandidateMatch;
  /** Fit and how quickly the person can send it, together. */
  score: number;
}

const VERDICT_ORDER: Record<MatchVerdict, number> = { sure: 2, likely: 1, reject: 0 };

function judged(file: CandidateFile): JudgedFile {
  return file;
}

function peerPoints(raw: RawCandidate): number {
  let points = raw.freeUploadSlots ? 10 : 0;
  if (raw.uploadSpeed > 5_000_000) points += 8;
  else if (raw.uploadSpeed > 1_000_000) points += 6;
  else if (raw.uploadSpeed > 300_000) points += 3;
  if (raw.queueLength > 50) points -= 6;
  else if (raw.queueLength > 10) points -= 3;
  return points;
}

function judgeForTrack(raw: RawCandidate, wanted: Wanted): CandidateMatch {
  let best: { file: CandidateFile; verdict: ReturnType<typeof judgeTrackFile> } | null = null;
  for (const file of raw.files) {
    if (file.kind !== "audio") continue;
    const verdict = judgeTrackFile(judged(file), wanted);
    if (
      !best ||
      VERDICT_ORDER[verdict.verdict] > VERDICT_ORDER[best.verdict.verdict] ||
      (verdict.verdict === best.verdict.verdict && verdict.score > best.verdict.score)
    ) {
      best = { file, verdict };
    }
  }
  if (!best) {
    return { verdict: "reject", fit: 0, reasons: ["release:no_audio"], file: null, length_diff_s: null, length_s: null, bitrate_kbps: null, matched_tracks: null };
  }
  return {
    verdict: best.verdict.verdict,
    fit: best.verdict.score,
    reasons: best.verdict.reasons,
    file: best.file.filename,
    length_diff_s: best.verdict.durationDiffSeconds,
    length_s: best.file.lengthSeconds ?? null,
    bitrate_kbps: effectiveBitrate(judged(best.file)),
    matched_tracks: null,
  };
}

function judgeForRelease(raw: RawCandidate, wanted: Wanted): CandidateMatch {
  const audio = raw.files.filter((f) => f.kind === "audio").map(judged);
  const verdict = judgeRelease(raw.directory, audio, {
    artist: wanted.artist,
    title: wanted.title,
    trackCount: wanted.trackCount,
    tracks: wanted.tracks?.map((t) => ({ title: t.title, durationMs: t.duration_ms })),
  });
  return {
    verdict: verdict.verdict,
    fit: verdict.score,
    reasons: verdict.reasons,
    file: null,
    length_diff_s: null,
    length_s: null,
    bitrate_kbps: null,
    matched_tracks: verdict.matchedTracks,
  };
}

export function judgeCandidate(raw: RawCandidate, wanted: Wanted): JudgedCandidate {
  const match = wanted.releaseType === "track" ? judgeForTrack(raw, wanted) : judgeForRelease(raw, wanted);
  const lyrics = raw.files.some((f) => f.extension === ".lrc") ? 2 : 0;
  // A wrong version never outranks a right one, however fast its owner is.
  const score =
    match.verdict === "reject"
      ? Math.min(20, Math.max(0, peerPoints(raw)))
      : Math.max(21, Math.min(100, Math.round(match.fit * 0.8 + peerPoints(raw) + lyrics)));
  return { raw, match, score };
}

export function compareJudged(a: JudgedCandidate, b: JudgedCandidate): number {
  return VERDICT_ORDER[b.match.verdict] - VERDICT_ORDER[a.match.verdict] || b.score - a.score;
}

/** Judge every folder and order them: sure, likely, then the rejected ones. */
export function judgeCandidates(raws: RawCandidate[], wanted: Wanted): JudgedCandidate[] {
  const folders = wanted.releaseType === "track" ? raws : mergeDiscFolders(raws);
  return folders.map((raw) => judgeCandidate(raw, wanted)).sort(compareJudged);
}

export function countSure(raws: RawCandidate[], wanted: Wanted): number {
  let sure = 0;
  for (const raw of raws) if (judgeCandidate(raw, wanted).match.verdict === "sure") sure += 1;
  return sure;
}

/**
 * Which other sources may replace one that failed. A sure match is only
 * replaced by another sure match, never by a guess.
 */
export function allowedReplacements<T extends { raw_json: string | null }>(candidates: T[], original: MatchVerdict | null): T[] {
  return candidates.filter((candidate) => {
    const verdict = parseMatch(candidate.raw_json)?.verdict;
    if (!verdict) return true;
    if (verdict === "reject") return false;
    return original === "sure" ? verdict === "sure" : true;
  });
}

export function parseMatch(rawJson: string | null): CandidateMatch | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as { match?: CandidateMatch };
    return parsed.match ?? null;
  } catch {
    return null;
  }
}
