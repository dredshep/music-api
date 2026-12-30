/**
 * The way to MusicBrainz and ListenBrainz. Both sit behind one front door, and
 * both are free for everybody, so this server asks slowly. When the door stays
 * shut, everyone in here leaves it alone for a while instead of knocking on.
 */
import { AppError } from "../middleware/errors";
import { log } from "../middleware/logging";

const HOUR = 60 * 60_000;
const REFUSALS = 3;
/** ListenBrainz allows 30 questions in 10 seconds. */
const LISTENBRAINZ_GAP_MS = 350;

const state = { refusals: 0, rest: 0, until: 0, nextAsk: 0 };

export const restingUntil = () => (state.until > Date.now() ? state.until : null);

/** Being slow is not a refusal. A connection that is cut off is. */
const refused = (error: unknown) => !(error instanceof Error && /abort|timeout|timed out/i.test(`${error.name} ${error.message}`));

export async function askMetaBrainz(url: string, init: RequestInit = {}): Promise<Response> {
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
    const response = await fetch(url, init);
    Object.assign(state, { refusals: 0, rest: 0, until: 0 });
    return response;
  } catch (error) {
    if (refused(error)) {
      state.refusals += 1;
      // After a rest, one more refusal is enough to know.
      if (state.refusals >= REFUSALS || state.rest > 0) {
        state.rest = Math.min(12 * HOUR, state.rest ? state.rest * 2 : HOUR);
        state.until = Date.now() + state.rest;
        state.refusals = 0;
        log("warn", "metabrainz_resting", { minutes: state.rest / 60_000, error: error instanceof Error ? error.message : String(error) });
      }
    }
    throw error;
  }
}

export function resetMetaBrainz() {
  Object.assign(state, { refusals: 0, rest: 0, until: 0, nextAsk: 0 });
}
