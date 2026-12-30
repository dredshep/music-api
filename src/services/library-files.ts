import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { getScanStatus } from "./navidrome";
import { listLibraryPaths } from "./navidrome-player";

/** `version` changes when a file came, went or moved, not with every scan. */
export type LibraryFiles = { version: string; files: Array<[id: string, path: string]> };

let known: (LibraryFiles & { scan: string }) | null = null;
let reading: Promise<LibraryFiles> | null = null;

export function forgetLibraryFilesForTests() {
  known = null;
}

/** Where every song is on the disk. Read again after each scan of Navidrome; during one, the last list still counts. */
export async function libraryFiles(): Promise<LibraryFiles> {
  const status = await getScanStatus();
  const scan = `${status.lastScan ?? ""}:${status.count}`;
  if (known && (known.scan === scan || status.scanning)) return known;
  reading ??= (async () => {
    const files = await listLibraryPaths();
    const version = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 24);
    // A list from the middle of a scan is not kept as the one of this scan.
    known = { version, files, scan: status.scanning ? "" : scan };
    return known;
  })().finally(() => { reading = null; });
  return reading;
}

const TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const typeOf = (name: string) => TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
/** The front comes first, then a name that says nothing. The back, the disc and the booklet are no covers. */
export function pictureRank(name: string): number {
  const plain = name.toLowerCase().replace(/\.[^.]+$/, "");
  if (/(^|[^a-z])(back|cd\d*|disc|disk|inlay|inside|inner|booklet|tray|matrix|trasera|small)([^a-z]|$)|albumart_.*small|albumartsmall/.test(plain)) return 0;
  if (/^(cover|folder|front|frontal|albumart)$/.test(plain)) return 3;
  return /front|cover|large/.test(plain) ? 2 : 1;
}

const LARGEST = 20_000_000;
/** The best picture in a folder, or in the folders of its discs. Null when there is none, or when the folder is not in the library. */
export async function folderPicture(root: string, folder: string): Promise<Blob | null> {
  const top = await realpath(root);
  const inside = async (place: string) => {
    const real = await realpath(place).catch(() => null);
    return real?.startsWith(top + sep) ? real : null;
  };
  const start = await inside(join(top, folder));
  if (!start) return null;
  const entries = await readdir(start, { withFileTypes: true }).catch(() => []);
  const deeper = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().slice(0, 12);
  for (const place of [start, ...deeper.map((name) => join(start, name))]) {
    const names = place === start ? entries.filter((entry) => entry.isFile()).map((entry) => entry.name) : await readdir(place).catch(() => []);
    const ranked = names.filter((name) => !name.startsWith(".") && typeOf(name) && pictureRank(name)).sort((a, b) => pictureRank(b) - pictureRank(a) || a.localeCompare(b));
    for (const name of ranked) {
      const file = await inside(join(place, name));
      const info = file && (await stat(file).catch(() => null));
      if (info && info.isFile() && info.size > 0 && info.size <= LARGEST) return Bun.file(file, { type: typeOf(name) });
    }
  }
  return null;
}
