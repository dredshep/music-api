/** What to take when somebody wants MP3: V0 first, then 320, then whatever comes closest. */
import { effectiveBitrate, LOSSLESS, type JudgedFile } from "./version-match";

export type Encoding = "V0" | "VBR" | "CBR";
export interface Sound {
  bitrate_kbps: number | null;
  encoding: Encoding | null;
}

const FIXED = [320, 256, 224, 192, 160, 128, 112, 96, 64];
/** Rates worked out from size and length are a little high, because of tags and pictures. */
function fixedRate(file: JudgedFile, kbps: number): number | undefined {
  return FIXED.find((rate) => (file.bitRate ? kbps === rate : kbps >= rate - 1 && kbps <= rate * 1.03));
}

/** How the files of one folder, or a single file, were made. */
export function soundOf(files: JudgedFile[], path = ""): Sound {
  const lossy = files.filter((file) => !LOSSLESS.has(file.extension));
  // Next to lossless files a few MP3s are extras.
  if (lossy.length * 2 <= files.length) {
    const rates = files.map(effectiveBitrate).filter((rate): rate is number => rate !== null);
    return { bitrate_kbps: rates.length ? Math.round(rates.reduce((a, b) => a + b, 0) / rates.length) : null, encoding: null };
  }
  const known = lossy.map((file) => ({ file, kbps: effectiveBitrate(file) })).filter((row): row is { file: JudgedFile; kbps: number } => row.kbps !== null);
  const mp3 = lossy.every((file) => file.extension === ".mp3");
  const named = mp3 && /(^|[^a-z0-9])v0([^a-z0-9]|$)/i.test(path);
  if (!known.length) return { bitrate_kbps: null, encoding: named ? "V0" : null };
  const fixed = known.map(({ file, kbps }) => fixedRate(file, kbps));
  const mean = Math.round(known.reduce((sum, row) => sum + row.kbps, 0) / known.length);
  if (fixed.filter(Boolean).length * 2 > known.length) {
    // The usual rate of the folder, not a mean that one odd file pulls away.
    const usual = [...new Set(fixed)].filter((rate): rate is number => rate !== undefined).sort((a, b) => fixed.filter((r) => r === b).length - fixed.filter((r) => r === a).length)[0]!;
    return { bitrate_kbps: usual, encoding: "CBR" };
  }
  return { bitrate_kbps: mean, encoding: mp3 && (named || (mean >= 215 && mean <= 300)) ? "V0" : "VBR" };
}

/** Points in place of the usual ones for sound quality, where lossless comes first. */
export function mp3Points(files: JudgedFile[], sound: Sound): number {
  const mp3 = files.filter((file) => file.extension === ".mp3").length * 2 > files.length;
  const lossless = files.filter((file) => LOSSLESS.has(file.extension)).length * 2 >= files.length;
  const kbps = sound.bitrate_kbps ?? 0;
  if (lossless) return 8;
  if (mp3 && sound.encoding === "V0") return 30;
  if (mp3 && kbps >= 310) return 28;
  if (mp3 && kbps >= 240) return 25;
  if (!mp3 && kbps >= 190) return 20;
  if (kbps >= 185) return 14;
  return kbps ? 2 : 5;
}
