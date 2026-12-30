/**
 * slskd's databases are large (hundreds of MB), and SQLite answers on the thread that asks:
 * the totals alone kept the whole server, music included, waiting for up to 5 seconds.
 * Here they have a thread of their own.
 */
import type * as Direct from "./slskd-db";

type Db = typeof Direct;
type Threaded = { [K in keyof Db as Db[K] extends (...args: never[]) => unknown ? K : never]: Db[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<R> : never };
type Answer = { id: number; value?: unknown; error?: string };

let worker: Worker | null = null;
let last = 0;
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

function thread(): Worker {
  if (worker) return worker;
  const started = new Worker(new URL("./slskd-db-worker.ts", import.meta.url).href, { env: { ...process.env } as Record<string, string> });
  started.unref();
  started.onmessage = ({ data }: MessageEvent<Answer>) => {
    const asked = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error === undefined) asked?.resolve(data.value);
    else asked?.reject(new Error(data.error));
  };
  started.onerror = (event) => {
    // The next question starts a new one.
    worker = null;
    for (const asked of waiting.values()) asked.reject(new Error(event.message || "The Soulseek database thread stopped"));
    waiting.clear();
  };
  return (worker = started);
}

export const slskdDb = new Proxy({} as Threaded, {
  get: (_, name) => (...args: unknown[]) => new Promise((resolve, reject) => {
    const id = ++last;
    waiting.set(id, { resolve, reject });
    thread().postMessage({ id, name: String(name), args });
  }),
});

/** Totals over years hardly change: show the last ones at once and count again behind them. */
export function remembered<T>(count: () => Promise<T>, freshMs: number): () => Promise<T> {
  let known: { value: T; at: number } | null = null;
  let running: Promise<T> | null = null;
  const again = () => (running ??= count().then((value) => { known = { value, at: Date.now() }; return value; }).finally(() => { running = null; }));
  return async () => {
    if (!known) return again();
    if (Date.now() - known.at > freshMs) again().catch(() => undefined);
    return known.value;
  };
}
