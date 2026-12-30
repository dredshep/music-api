/** The other side of slskd-db-thread.ts. */
import * as slskdDb from "./slskd-db";

declare const self: Worker;
self.onmessage = ({ data }: MessageEvent<{ id: number; name: string; args: unknown[] }>) => {
  try {
    const ask = (slskdDb as unknown as Record<string, (...args: unknown[]) => unknown>)[data.name]!;
    self.postMessage({ id: data.id, value: ask(...data.args) });
  } catch (error) {
    self.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
  }
};
