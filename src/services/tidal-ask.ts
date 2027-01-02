/** The way to TIDAL's official catalogue, with the keys of a free developer app. It wants to be asked slowly. */
import { AsyncLocalStorage } from "node:async_hooks";
import { getConfig } from "../config";
import { AppError } from "../middleware/errors";

const API = "https://openapi.tidal.com/v2";
const COUNTRY = "ES";

export type Ref = { id: string; type: string };
export type Row = Ref & {
  attributes?: {
    name?: string; title?: string; version?: string | null; isrc?: string; duration?: string; explicit?: boolean; numberOfFollowers?: number;
    numberOfTrackItems?: number; albumType?: string; releaseDate?: string; copyright?: { text?: string }; files?: Array<{ href: string; meta?: { width?: number } }>;
  };
  relationships?: Record<string, { data?: Ref | Ref[] | null; links?: { next?: string } } | undefined>;
};
export type Answer = { data?: Row | Row[]; included?: Row[]; links?: { next?: string } };

/** Questions straight after each other are refused after about ten. Two in a second are fine (tried 2027-01-02). */
export const pace = { gapMs: 500, secondMs: 1000 };
const state = { token: "", tokenUntil: 0, pausedUntil: 0, nextAsk: 0 };
/** For tests. */
export const forget = () => Object.assign(state, { token: "", tokenUntil: 0, pausedUntil: 0, nextAsk: 0 });
const unavailable = (why: string) => new AppError("CATALOG_UNAVAILABLE", `TIDAL ${why}`, 502, true);
export const hasKeys = () => Boolean(getConfig().TIDAL_CLIENT_ID && getConfig().TIDAL_CLIENT_SECRET);

async function tokenOf(): Promise<string> {
  if (state.token && state.tokenUntil > Date.now()) return state.token;
  const { TIDAL_CLIENT_ID: id, TIDAL_CLIENT_SECRET: secret } = getConfig();
  const response = await fetch("https://auth.tidal.com/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${id}:${secret}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!response.ok || !data?.access_token) throw unavailable(`refused the login (${response.status})`);
  state.token = data.access_token;
  state.tokenUntil = Date.now() + Math.max(60, (data.expires_in ?? 3600) - 300) * 1000;
  return state.token;
}

async function askNow(path: string, values: Record<string, string>): Promise<Answer> {
  for (let attempt = 0; ; attempt++) {
    if (state.pausedUntil > Date.now()) throw unavailable("asked for some rest");
    await Bun.sleep(Math.max(0, state.nextAsk - Date.now()));
    state.nextAsk = Date.now() + pace.gapMs;
    const response = await fetch(`${API}${path}?${new URLSearchParams({ countryCode: COUNTRY, ...values })}`, {
      headers: { Authorization: `Bearer ${await tokenOf()}`, Accept: "application/vnd.api+json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return (await response.json()) as Answer;
    if (response.status === 404) return {};
    if (response.status === 401 && attempt === 0) { state.token = ""; continue; }
    if (response.status === 429) {
      const rest = Math.min(600, Math.max(1, Number(response.headers.get("retry-after")) || 3));
      if (rest <= 5 && attempt < 2) { await Bun.sleep(rest * pace.secondMs); continue; }
      state.pausedUntil = Date.now() + Math.max(30, rest) * 1000;
    }
    throw unavailable(`returned ${response.status}`);
  }
}

/** Long lists of songs, for mixes. Somebody who opens a page goes before them. */
const inBackground = new AsyncLocalStorage<true>();
export const unhurried = <T>(work: () => Promise<T>): Promise<T> => inBackground.run(true, work);

const waiting: { soon: Array<() => Promise<void>>; later: Array<() => Promise<void>> } = { soon: [], later: [] };
let busy = false;
async function work() {
  if (busy) return;
  busy = true;
  for (let next; (next = waiting.soon.shift() ?? waiting.later.shift()); ) await next();
  busy = false;
}
/** One question at a time. */
export function ask(path: string, values: Record<string, string>): Promise<Answer> {
  return new Promise((resolve, reject) => {
    waiting[inBackground.getStore() ? "later" : "soon"].push(() => askNow(path, values).then(resolve, reject));
    void work();
  });
}
