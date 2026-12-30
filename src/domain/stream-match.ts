/**
 * Picks the right upload of a song on YouTube or SoundCloud with the same rules
 * that judge files on Soulseek, so "the original" means the same thing everywhere.
 */
import { fold, judgeTrackFile, type MatchVerdict, type WantedTrack } from "./version-match";

export interface StreamCandidate {
  source: string;
  id: string;
  title: string;
  artist: string;
  album?: string | null;
  seconds?: number | null;
  explicit?: boolean;
}

export interface JudgedStream extends StreamCandidate {
  verdict: MatchVerdict;
  score: number;
  reasons: string[];
}

/** The most a last resort may differ in length: a video with an intro, not a live take. */
const LAST_RESORT_SECONDS = 25;

const flat = (text: string) => text.replace(/[\\/]+/g, " ");

export function judgeStream(candidate: StreamCandidate, wanted: WantedTrack & { explicit?: boolean }): JudgedStream {
  const judge = (seconds: number | null | undefined) => judgeTrackFile({
    // Channels are called "PortisheadVEVO" and "Portishead - Topic".
    filename: [
      flat(candidate.artist.replace(/VEVO$/i, "").replace(/ - Topic$/i, "")) || "unknown",
      flat(candidate.album ?? "") || "unknown",
      `${flat(candidate.title)}.webm`,
    ].join("/"),
    size: 0,
    extension: ".webm",
    ...(seconds ? { lengthSeconds: seconds } : {}),
  }, wanted);

  const result = judge(candidate.seconds);
  const { reasons } = result;
  const byArtist = !reasons.includes("artist:not_in_path");
  let { verdict, score } = result;
  const reject = (reason: string): JudgedStream => ({ ...candidate, verdict: "reject", score: 0, reasons: [reason, ...reasons] });

  if (verdict === "reject") {
    const offBy = /^length:off_by_(\d+)s$/.exec(reasons[0] ?? "");
    if (!offBy || !byArtist || Number(offBy[1]) > LAST_RESORT_SECONDS) return { ...candidate, verdict, score, reasons };
    verdict = "likely";
    score = Math.max(1, 12 - Math.round(Number(offBy[1]) / 3));
    return { ...candidate, verdict, score, reasons };
  }
  // A cover with the right title and length is still a cover.
  if (!byArtist) return reject("artist:someone_else");
  if (wanted.explicit !== undefined && candidate.explicit !== undefined && candidate.explicit !== wanted.explicit) score -= 6;
  // Songs named exactly like the wanted one come before "Title (Official Video)".
  if (fold(candidate.title) === fold(wanted.title)) score += 6;
  const sure = reasons.every((reason) => /^(album|quality):/.test(reason));
  return { ...candidate, verdict: sure ? "sure" : "likely", score: Math.max(1, Math.min(100, score)), reasons };
}

/** Best first; the ones that are another song or version are left out. */
export function rankStreams(candidates: StreamCandidate[], wanted: WantedTrack & { explicit?: boolean }): JudgedStream[] {
  return candidates
    .map((candidate, index) => ({ judged: judgeStream(candidate, wanted), index }))
    .filter(({ judged }) => judged.verdict !== "reject")
    .sort((a, b) =>
      Number(b.judged.verdict === "sure") - Number(a.judged.verdict === "sure") ||
      b.judged.score - a.judged.score ||
      a.index - b.index)
    .map(({ judged }) => judged);
}
