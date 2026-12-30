/**
 * The way to MusicBrainz and ListenBrainz. Both sit behind one front door, and
 * both are free for everybody, so this server asks slowly. When a connection
 * is cut off it tries the other way in (IPv6, through `src/ipv6-relay.ts`).
 * Only when both stay shut does everyone in here leave them alone for a while.
 */
import { lookup } from "node:dns/promises";
import { AppError } from "../middleware/errors";
import { log } from "../middleware/logging";

const MINUTE = 60_000;
const REFUSALS = 3;
const FIRST_REST = 5 * MINUTE;
const LONGEST_REST = 60 * MINUTE;
/**
 * ListenBrainz answers 30 questions in 10 seconds (its x-ratelimit-limit header). Its documentation asks for one a
 * second, but the owner does not want slower first lookups (2026-12-30).
 */
const LISTENBRAINZ_GAP_MS = 350;

const state = { refusals: 0, rest: 0, until: 0, nextAsk: 0, relay: false };

/** Replaced in tests, which never reach the internet. */
export const names = { lookup: (host: string): Promise<unknown> => lookup(host) };

export const restingUntil = () => (state.until > Date.now() ? state.until : null);

/** Being slow is not a refusal. A connection that is cut off is. */
const slow = (error: unknown) => error instanceof Error && /abort|timeout|timed out/i.test(`${error.name} ${error.message}`);

async function askEitherWay(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const sockets = process.env.METABRAINZ_RELAY_DIR;
  const send = (relay: boolean) => fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    ...(relay ? { unix: `${sockets}/${new URL(url).host}.sock` } : {}),
  });
  if (!sockets) return send(false);
  const first = state.relay;
  try {
    return await send(first);
  } catch (error) {
    // The next question goes the other way too, until that one fails.
    state.relay = !first;
    if (slow(error)) throw error;
    const response = await send(!first).catch(() => { throw error; });
    log("warn", "metabrainz_other_way", { relay: !first, error: error instanceof Error ? error.message : String(error) });
    return response;
  }
}

/** The time limit starts when the question is sent, not while it waits its turn. */
export async function askMetaBrainz(url: string, init: Omit<RequestInit, "signal"> = {}, timeoutMs = 15_000): Promise<Response> {
  const resting = () => {
    const until = restingUntil();
    if (until) throw new AppError("METABRAINZ_RESTING", "MusicBrainz and ListenBrainz do not answer this server right now", 503, true, undefined, until - Date.now());
  };
  resting();
  if (url.includes("listenbrainz.org")) {
    const at = Math.max(Date.now(), state.nextAsk);
    state.nextAsk = at + LISTENBRAINZ_GAP_MS;
    if (at > Date.now()) await new Promise((resolve) => setTimeout(resolve, at - Date.now()));
    resting();
  }
  try {
    const response = await askEitherWay(url, init, timeoutMs);
    Object.assign(state, { refusals: 0, rest: 0, until: 0 });
    return response;
  } catch (error) {
    // A name that cannot be looked up is trouble on this side, not a refusal.
    const refused = !slow(error) && await names.lookup(new URL(url).host).then(() => true, () => false);
    // Questions already on their way when the rest began do not make it longer.
    if (refused && !restingUntil()) {
      state.refusals += 1;
      // After a rest, one more refusal is enough to know.
      if (state.refusals >= REFUSALS || state.rest > 0) {
        state.rest = Math.min(LONGEST_REST, state.rest ? state.rest * 2 : FIRST_REST);
        state.until = Date.now() + state.rest;
        state.refusals = 0;
        log("warn", "metabrainz_resting", { minutes: state.rest / MINUTE, error: error instanceof Error ? error.message : String(error) });
      }
    }
    throw error;
  }
}

export function resetMetaBrainz() {
  Object.assign(state, { refusals: 0, rest: 0, until: 0, nextAsk: 0, relay: false });
}
