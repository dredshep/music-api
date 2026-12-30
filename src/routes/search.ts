import { Hono } from "hono";
import { z } from "zod";
import { AppError } from "../middleware/errors";
import { getConfig } from "../config";
import { log } from "../middleware/logging";
import * as slskd from "../services/slskd";
import type { SearchCollectionDiagnostics } from "../services/slskd";
import {
  getSearch,
  updateSearchLifecycle,
  buildSearchLifecycle,
  touchSearchUsage,
  type SearchRecord,
} from "../db/repositories/searches";
import { getVariantsForSearch } from "../db/repositories/search-variants";
import {
  upsertCandidate,
  getCandidatesBySearch,
  type CandidateRecord,
} from "../db/repositories/candidates";
import {
  groupByDirectory,
  computeStats,
  buildDisplayRelease,
  toCandidateFile,
  type RawCandidate,
  type CandidateFile,
} from "../domain/candidates";
import { detectFlags } from "../domain/flags";
import { matchLibraryAlbums } from "../domain/matching";
import {
  compareJudged,
  countSure,
  judgeCandidate,
  judgeCandidates,
  parseMatch,
  type Wanted,
} from "../domain/candidate-judging";
import { getNavidromeMatchIndex, getOrBuildLibrarySnapshot } from "../services/library-snapshot";
import * as navidrome from "../services/navidrome";
import { searchSemaphore } from "../middleware/semaphore";
import { getOrCreateSemanticSearch } from "../services/search-service";

export const searchRoutes = new Hono();

const formatEnum = z.enum(["FLAC", "MP3", "AAC", "OGG", "OPUS", "WAV", "ALAC", "WMA", "APE"]);

/**
 * What is already known about the music. Everything is optional, but length
 * is what tells an album version from a live take or a radio edit.
 */
const wantedFields = {
  album: z.string().max(500).optional(),
  duration_ms: z.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
  track_count: z.number().int().positive().max(500).optional(),
  tracks: z
    .array(z.object({ title: z.string().min(1).max(500), duration_ms: z.number().int().positive().optional() }))
    .max(200)
    .optional(),
  /** MP3 first: V0, 320 and so on, and lossless only when there is nothing decent. */
  format: z.enum(["mp3"]).optional(),
};

// --- POST /search: start a new search ---

const searchSchema = z.object({
  ...wantedFields,
  artist: z.string().min(1).max(500),
  title: z.string().min(1).max(500),
  release_type: z
    .enum(["album", "ep", "single", "track", "any"])
    .optional()
    .default("album"),
  preferred_formats: z.array(formatEnum).max(10).optional().default(["FLAC", "MP3"]),
  prefer_lrc: z.boolean().optional().default(true),
  max_candidates: z.coerce.number().min(1).max(20).optional().default(10),
  force_new: z.boolean().optional().default(false),
});

searchRoutes.post("/search", async (c) => {
  return searchSemaphore.run(async () => {
    const body = await c.req.json();
    const parsed = searchSchema.safeParse(body);

    if (!parsed.success) {
      throw new AppError(
        "VALIDATION_ERROR",
        parsed.error.issues.map((i) => i.message).join("; "),
        400
      );
    }

    const { artist, title, release_type, preferred_formats, prefer_lrc, max_candidates, force_new } =
      parsed.data;
    const config = getConfig();
    const wanted = wantedFrom(parsed.data);

    log("info", "soulseek_search_initiated", {
      artist,
      title,
      force_new,
    });

    const semantic = await getOrCreateSemanticSearch({
      artist,
      title,
      releaseType: release_type,
      preferredFormats: wanted.format === "mp3" ? ["MP3"] : preferred_formats,
      preferLrc: prefer_lrc,
      maxCandidates: max_candidates,
      forceNew: force_new,
      wanted,
    });

    const { searchRecord, slskdSearchIds } = semantic;

    // If reused and we have existing candidates, check if they're still fresh
    if (semantic.reused) {
      const existingCandidates = getCandidatesBySearch(searchRecord.id);
      const hasFreshCandidates = existingCandidates.length > 0 &&
        existingCandidates.some((c) => new Date(c.expires_at) > new Date());

      if (hasFreshCandidates) {
        const finalCandidates = existingCandidates.slice(0, max_candidates);
        const lifecycle = buildFallbackLifecycle(searchRecord);

        log("info", "soulseek_search_reused_cached", {
          search_id: searchRecord.id,
          cached_candidates: finalCandidates.length,
        });

        return c.json({
          search_id: searchRecord.id,
          query: { artist, title, release_type },
          lifecycle,
          reused: true,
          warnings: [],
          candidates: finalCandidates.map(serializeCandidate),
        });
      }
    }

    // Collect results from slskd (fresh or refreshed)
    const collectFn = semantic.reused
      ? () => slskd.refreshSearchResults(slskdSearchIds, { waitMs: 60_000 })
      : () => slskd.collectSearchResults(slskdSearchIds, {
          minMs: config.SEARCH_COLLECTION_MS,
          maxMs: collectionLimit(wanted, prefer_lrc),
          preferLrc: prefer_lrc,
          enough: enoughFor(wanted),
        });

    const { responses, diagnostics } = await collectFn();

    const result = await processResponses({
      responses,
      searchRecord,
      wanted,
      preferLrc: prefer_lrc,
      maxCandidates: max_candidates,
    });

    const lifecycle = buildSearchLifecycle(searchRecord, diagnostics);
    updateSearchLifecycle(searchRecord.id, {
      state: diagnostics.settled ? "settled" : "collecting",
      diagnostics,
      candidateCount: result.candidates.length,
      lifecycle,
    });

    const warnings = buildWarnings(diagnostics, result.candidates.length);

    log("info", "soulseek_search_completed", {
      search_id: searchRecord.id,
      raw_results: diagnostics.rawFileCount,
      candidate_directories: diagnostics.uniqueDirectories,
      directories_enriched: result.enrichedCount,
      returned_candidates: result.candidates.length,
      settled: diagnostics.settled,
      reused: semantic.reused,
    });

    return c.json({
      search_id: searchRecord.id,
      query: { artist, title, release_type },
      lifecycle,
      reused: semantic.reused,
      diagnostics: {
        raw_file_count: diagnostics.rawFileCount,
        locked_file_count: diagnostics.lockedFileCount,
        peer_response_count: diagnostics.peerResponseCount,
        unique_peers: diagnostics.uniquePeers,
        unique_directories: diagnostics.uniqueDirectories,
        audio_directories: diagnostics.audioDirectories,
        lrc_directories: diagnostics.lrcDirectories,
        collection_ms: diagnostics.collectionMs,
        enrichment_successes: result.enrichedCount,
        enrichment_failures: result.enrichmentFailures,
      },
      warnings,
      candidates: result.candidates.map(serializeCandidate),
    });
  });
});

// --- GET /searches/:search_id: refresh an existing search ---

searchRoutes.get("/searches/:search_id", async (c) => {
  const searchId = c.req.param("search_id");

  const search = getSearch(searchId);
  if (!search) {
    throw new AppError("SEARCH_NOT_FOUND", "Search not found", 404);
  }

  touchSearchUsage(search.id);

  const opts = parseSearchOptions(search);

  // Resolve active slskd IDs: prefer the variants table, fall back to legacy column
  const variants = getVariantsForSearch(search.id);
  let slskdIds: string[] = variants.length > 0
    ? variants.map((v) => v.slskd_search_id)
    : search.slskd_search_ids_json
      ? JSON.parse(search.slskd_search_ids_json)
      : [];

  let diagnostics: SearchCollectionDiagnostics | null = null;

  // Check if candidates are stale (expired or absent)
  const existingCandidates = getCandidatesBySearch(searchId);
  const hasFreshCandidates = existingCandidates.length > 0 &&
    existingCandidates.some((c) => new Date(c.expires_at) > new Date());

  if (slskdIds.length > 0 && !hasFreshCandidates) {
    // Candidates are stale — refresh from existing slskd searches
    const collection = await slskd.refreshSearchResults(slskdIds, {
      waitMs: 15000,
    });
    diagnostics = collection.diagnostics;

    await processResponses({
      responses: collection.responses,
      searchRecord: search,
      wanted: opts.wanted,
      preferLrc: opts.preferLrc,
      maxCandidates: opts.maxCandidates,
    });

    const lifecycle = buildSearchLifecycle(search, diagnostics);
    updateSearchLifecycle(search.id, {
      state: diagnostics.settled ? "settled" : "collecting",
      diagnostics,
      candidateCount: getCandidatesBySearch(search.id).length,
      lifecycle,
    });
  } else if (slskdIds.length > 0) {
    // Candidates are fresh — still poll for latest responses but don't block long
    try {
      const collection = await slskd.refreshSearchResults(slskdIds, {
        waitMs: 5000,
      });
      diagnostics = collection.diagnostics;

      await processResponses({
        responses: collection.responses,
        searchRecord: search,
        wanted: opts.wanted,
        preferLrc: opts.preferLrc,
        maxCandidates: opts.maxCandidates,
      });

      updateSearchLifecycle(search.id, {
        state: diagnostics.settled ? "settled" : "collecting",
        diagnostics,
        candidateCount: getCandidatesBySearch(search.id).length,
      });
    } catch {
      // Non-critical: return existing candidates if refresh fails
    }
  }

  const candidates = getCandidatesBySearch(searchId);
  const maxCandidates = opts.maxCandidates;
  const finalCandidates = candidates.slice(0, maxCandidates);

  const lifecycle = diagnostics
    ? buildSearchLifecycle(search, diagnostics)
    : buildFallbackLifecycle(search);

  const warnings = diagnostics
    ? buildWarnings(diagnostics, finalCandidates.length)
    : [];

  return c.json({
    search_id: search.id,
    query: {
      artist: search.artist,
      title: search.title,
      release_type: search.release_type,
    },
    lifecycle,
    diagnostics: diagnostics
      ? {
          raw_file_count: diagnostics.rawFileCount,
          locked_file_count: diagnostics.lockedFileCount,
          peer_response_count: diagnostics.peerResponseCount,
          unique_peers: diagnostics.uniquePeers,
          unique_directories: diagnostics.uniqueDirectories,
          audio_directories: diagnostics.audioDirectories,
          lrc_directories: diagnostics.lrcDirectories,
          collection_ms: diagnostics.collectionMs,
        }
      : undefined,
    warnings,
    candidates: finalCandidates.map(serializeCandidate),
  });
});

// --- POST /acquire/preview: check library, then search ---

const acquirePreviewSchema = z.object({
  ...wantedFields,
  artist: z.string().min(1),
  title: z.string().min(1),
  release_type: z
    .enum(["album", "ep", "single", "track", "any"])
    .optional()
    .default("album"),
});

searchRoutes.post("/acquire/preview", async (c) => {
  const body = await c.req.json();
  const parsed = acquirePreviewSchema.safeParse(body);

  if (!parsed.success) {
    throw new AppError(
      "VALIDATION_ERROR",
      parsed.error.issues.map((i) => i.message).join("; "),
      400
    );
  }

  const { artist, title, release_type } = parsed.data;
  const config = getConfig();
  const wanted = wantedFrom(parsed.data);

  // One song: look for the song itself. Its title may also be an album's.
  if (release_type === "track") {
    const owned = await findOwnedTrack(wanted);
    if (owned) return c.json({ status: "matched", library_match: owned, candidates: [] });
  }

  // Check library first
  const query = `${artist} ${title}`;
  const results = release_type === "track"
    ? { albums: [] }
    : await navidrome.search3(query, { albumCount: 20, songCount: 0 });
  const matchResult = matchLibraryAlbums(artist, title, results.albums);

  if (release_type !== "track" && matchResult.matched && matchResult.confidence >= 0.9) {
    const topMatch = matchResult.matches[0];
    return c.json({
      status: "matched",
      library_match: topMatch
        ? {
            artist: topMatch.artist,
            title: topMatch.title,
            navidrome_id: topMatch.navidromeId,
          }
        : null,
      candidates: [],
    });
  }

  const preferredFormats: Array<"FLAC" | "MP3"> = wanted.format === "mp3" ? ["MP3"] : ["FLAC", "MP3"];

  const semantic = await getOrCreateSemanticSearch({
    artist,
    title,
    releaseType: release_type,
    preferredFormats,
    preferLrc: true,
    maxCandidates: config.DEFAULT_MAX_CANDIDATES,
    wanted,
  });

  const { searchRecord, slskdSearchIds } = semantic;

  // If reused with fresh candidates, return them immediately
  if (semantic.reused) {
    const existingCandidates = getCandidatesBySearch(searchRecord.id);
    const hasFresh = existingCandidates.length > 0 &&
      existingCandidates.some((c) => new Date(c.expires_at) > new Date());

    if (hasFresh) {
      const finalCandidates = existingCandidates.slice(0, config.DEFAULT_MAX_CANDIDATES);

      return c.json({
        status: "not_found",
        library_match: null,
        search_id: searchRecord.id,
        lifecycle: buildFallbackLifecycle(searchRecord),
        reused: true,
        candidates: finalCandidates.map(serializeCandidate),
      });
    }
  }

  // Collect results from slskd
  const collectFn = semantic.reused
    ? () => slskd.refreshSearchResults(slskdSearchIds, { waitMs: 60_000 })
    : () => slskd.collectSearchResults(slskdSearchIds, {
        minMs: config.SEARCH_COLLECTION_MS,
        maxMs: collectionLimit(wanted, true),
        preferLrc: true,
        enough: enoughFor(wanted),
      });

  const { responses, diagnostics } = await collectFn();

  const result = await processResponses({
    responses,
    searchRecord,
    wanted,
    preferLrc: true,
    maxCandidates: config.DEFAULT_MAX_CANDIDATES,
  });

  const lifecycle = buildSearchLifecycle(searchRecord, diagnostics);
  updateSearchLifecycle(searchRecord.id, {
    state: diagnostics.settled ? "settled" : "collecting",
    diagnostics,
    candidateCount: result.candidates.length,
    lifecycle,
  });

  const finalCandidates = result.candidates.slice(0, config.DEFAULT_MAX_CANDIDATES);

  return c.json({
    status: "not_found",
    library_match: null,
    search_id: searchRecord.id,
    lifecycle,
    reused: semantic.reused,
    candidates: finalCandidates.map(serializeCandidate),
  });
});

// --- Shared pipeline ---

interface ProcessResult {
  candidates: CandidateRecord[];
  enrichedCount: number;
  enrichmentFailures: number;
}

function wantedFrom(input: {
  artist: string;
  title: string;
  release_type: string;
  album?: string;
  duration_ms?: number;
  track_count?: number;
  tracks?: Array<{ title: string; duration_ms?: number }>;
  format?: "mp3";
}): Wanted {
  return {
    artist: input.artist,
    title: input.title,
    releaseType: input.release_type,
    ...(input.album ? { album: input.album } : {}),
    ...(input.duration_ms ? { durationMs: input.duration_ms } : {}),
    ...(input.track_count ? { trackCount: input.track_count } : {}),
    ...(input.tracks?.length ? { tracks: input.tracks } : {}),
    ...(input.format ? { format: input.format } : {}),
  };
}

/** Enough good answers to stop waiting for slower people. */
function enoughFor(wanted: Wanted) {
  const target = wanted.releaseType === "track" ? 8 : 4;
  return (responses: slskd.SearchCollectionResult["responses"]) =>
    countSure(groupByDirectory(responses), wanted) >= target;
}

function collectionLimit(wanted: Wanted, preferLrc: boolean): number {
  if (wanted.releaseType === "track") return 22_000;
  return preferLrc ? 45_000 : 30_000;
}

async function findOwnedTrack(wanted: Wanted) {
  try {
    const snapshot = await getOrBuildLibrarySnapshot(false);
    const result = getNavidromeMatchIndex(snapshot).lookup({
      artist: wanted.artist,
      title: wanted.title,
      album: wanted.album,
      durationMs: wanted.durationMs,
    });
    if (result.status !== "matched" || !result.match) return null;
    return { artist: result.match.artist, title: result.match.title, navidrome_id: result.match.navidromeId };
  } catch {
    // Without the library list the search is still useful.
    return null;
  }
}

async function processResponses(params: {
  responses: slskd.SearchCollectionResult["responses"];
  searchRecord: SearchRecord;
  wanted: Wanted;
  preferLrc: boolean;
  maxCandidates: number;
}): Promise<ProcessResult> {
  const { responses, searchRecord, wanted, maxCandidates } = params;
  const config = getConfig();

  const ranked = judgeCandidates(groupByDirectory(responses), wanted);

  // Asking people for their full folder listing is slow, so only the folders
  // that could win are looked up. A single song needs it for cover and lyrics
  // alone; a release needs it to count its tracks.
  const lookups = wanted.releaseType === "track" ? Math.min(maxCandidates, 8) : Math.max(maxCandidates * 2, 20);
  const promising = ranked.filter((c) => c.match.verdict !== "reject" || isIncomplete(c.match.reasons));
  const top = promising.slice(0, lookups);
  const { enriched, failures } = await enrichCandidatesWithTimeout(top.map((c) => c.raw), {
    timeoutMs: 10000,
    concurrency: 5,
  });

  const rest = ranked.filter((c) => !top.includes(c));
  const final = [...enriched.map((raw) => judgeCandidate(raw, wanted)), ...rest].sort(compareJudged);

  const candidateRecords: CandidateRecord[] = [];
  for (const { raw, match, score } of final) {
    if (candidateRecords.length >= maxCandidates) break;
    const stats = computeStats(raw.files);
    if (stats.audioFileCount === 0) continue;

    const flags = detectFlags({
      directoryName: raw.directory,
      filenames: raw.files.map((f) => f.filename),
      audioFormats: stats.audioFormats,
      audioFileCount: stats.audioFileCount,
      lrcCount: stats.matchingLrcCount,
      freeUploadSlots: raw.freeUploadSlots,
      uploadSpeed: raw.uploadSpeed,
      queueLength: raw.queueLength,
    });
    if (match.verdict === "reject") flags.push("possible_wrong_release");

    const chosen = match.file ? raw.files.find((f) => f.filename === match.file) : undefined;
    const record = upsertCandidate({
      searchId: searchRecord.id,
      peer: raw.peer,
      remoteDirectory: raw.directory,
      displayRelease: buildDisplayRelease(raw.directory, wanted.artist, wanted.title),
      format: chosen ? chosen.extension.replace(".", "").toUpperCase() : stats.dominantFormat,
      trackCount: stats.trackCount,
      audioFileCount: stats.audioFileCount,
      lrcCount: stats.matchingLrcCount,
      imageCount: stats.imageCount,
      sidecarCount: stats.sidecarCount,
      lrcCoverage: stats.lrcCoverage,
      totalBytes: chosen ? chosen.size : stats.totalBytes,
      uploadSpeed: raw.uploadSpeed,
      freeUploadSlots: raw.freeUploadSlots,
      queueLength: raw.queueLength,
      score,
      reason: match.reasons.join(", "),
      flags,
      files: raw.files,
      raw: { match },
      ttlMinutes: config.SEARCH_RESULT_TTL_MINUTES,
    });

    candidateRecords.push(record);
  }

  candidateRecords.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return { candidates: candidateRecords, enrichedCount: enriched.length, enrichmentFailures: failures };
}

/** The search showed only some of the folder; the full listing may complete it. */
function isIncomplete(reasons: string[]): boolean {
  return /^release:(incomplete_|tracks_do_not_match)/.test(reasons[0] ?? "");
}

// --- Enrichment with concurrency and timeout ---

async function enrichCandidatesWithTimeout(
  candidates: RawCandidate[],
  opts: { timeoutMs: number; concurrency: number }
): Promise<{ enriched: RawCandidate[]; failures: number }> {
  const { timeoutMs, concurrency } = opts;
  const deadline = Date.now() + timeoutMs;
  const enriched: RawCandidate[] = [];
  let failures = 0;

  // Process in batches of `concurrency`
  for (let i = 0; i < candidates.length; i += concurrency) {
    if (Date.now() >= deadline) {
      // Budget exhausted — use original files for remaining
      for (let j = i; j < candidates.length; j++) {
        enriched.push(candidates[j]!);
      }
      break;
    }

    const batch = candidates.slice(i, i + concurrency);
    const remaining = deadline - Date.now();

    const results = await Promise.all(
      batch.map((raw) => enrichSingleCandidate(raw, remaining))
    );

    for (const r of results) {
      enriched.push(r.candidate);
      if (!r.success) failures++;
    }
  }

  return { enriched, failures };
}

async function enrichSingleCandidate(
  raw: RawCandidate,
  timeoutMs: number
): Promise<{ candidate: RawCandidate; success: boolean }> {
  // Joined disc folders have no single folder to ask for.
  if (raw.merged) return { candidate: raw, success: true };
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const dirInfo = await slskd.getUserDirectory(raw.peer, raw.directory);

      if (dirInfo?.files && dirInfo.files.length > 0) {
        // Folder listings sometimes leave out length and bitrate that the
        // search result had, and those decide which version a file is.
        const known = new Map(raw.files.map((f) => [f.filename, f]));
        const enrichedFiles: CandidateFile[] = dirInfo.files.map((f) => {
          const file = toCandidateFile(f);
          return { ...known.get(file.filename), ...file };
        });

        return {
          candidate: { ...raw, files: enrichedFiles },
          success: true,
        };
      }
    } finally {
      clearTimeout(timeout);
    }

    return { candidate: raw, success: true };
  } catch {
    return { candidate: raw, success: false };
  }
}

// --- Helpers ---

function parseSearchOptions(search: SearchRecord): {
  preferredFormats: string[];
  preferLrc: boolean;
  maxCandidates: number;
  releaseType: string;
  wanted: Wanted;
} {
  const bare: Wanted = { artist: search.artist, title: search.title, releaseType: search.release_type ?? "album" };
  if (search.search_options_json) {
    try {
      const opts = JSON.parse(search.search_options_json);
      return {
        preferredFormats: opts.preferred_formats ?? ["FLAC", "MP3"],
        preferLrc: opts.prefer_lrc ?? true,
        maxCandidates: opts.max_candidates ?? 10,
        releaseType: opts.release_type ?? search.release_type ?? "album",
        wanted: opts.wanted ?? bare,
      };
    } catch {
      // fall through
    }
  }

  return {
    preferredFormats: search.preferred_formats_json
      ? JSON.parse(search.preferred_formats_json)
      : ["FLAC", "MP3"],
    preferLrc: search.prefer_lrc === 1,
    maxCandidates: search.max_candidates ?? 10,
    releaseType: search.release_type ?? "album",
    wanted: bare,
  };
}

function serializeCandidate(r: CandidateRecord) {
  return {
    id: r.id,
    release: r.display_release,
    peer: r.peer,
    format: r.format,
    track_count: r.track_count,
    lrc_count: r.lrc_count,
    lrc_coverage: r.lrc_coverage,
    has_cover: (r.image_count ?? 0) > 0,
    size_mb: r.total_bytes ? Math.round((r.total_bytes / 1024 / 1024) * 10) / 10 : null,
    upload_speed_mbps: r.upload_speed
      ? Math.round((r.upload_speed / 1000000) * 10) / 10
      : null,
    free_upload_slots: Boolean(r.free_upload_slots),
    queue_length: r.queue_length,
    score: r.score,
    flags: r.flags_json ? JSON.parse(r.flags_json) : [],
    reason: r.reason,
    match: parseMatch(r.raw_json),
  };
}

function buildWarnings(
  diagnostics: SearchCollectionDiagnostics,
  candidateCount: number
): string[] {
  const warnings: string[] = [];

  if (diagnostics.rawFileCount > 0 && candidateCount === 0) {
    warnings.push("raw_results_without_candidates");
  }

  if (!diagnostics.settled && candidateCount === 0) {
    warnings.push("search_still_collecting");
  }

  const failedSearches = diagnostics.searchStates.filter((s) =>
    s.state.toLowerCase().includes("errored") || s.state.toLowerCase().includes("timedout")
  );
  if (failedSearches.length > 0 && failedSearches.length < diagnostics.searchStates.length) {
    warnings.push("partial_upstream_failure");
  }

  return warnings;
}

function buildFallbackLifecycle(search: SearchRecord) {
  const ageMs = Date.now() - new Date(search.created_at).getTime();
  if (search.lifecycle_json) {
    try {
      return JSON.parse(search.lifecycle_json);
    } catch {
      // fall through
    }
  }
  return {
    state: search.state ?? "collecting",
    age_ms: ageMs,
    collection_ms: 0,
    settled: search.state === "settled",
    last_new_result_at: search.last_refreshed_at,
    recommended_refresh_after_ms: null,
  };
}
