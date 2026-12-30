/** Bun reads .env by itself. Tests must never see the real keys or reach the real services. */
import { existsSync, readFileSync } from "node:fs";

const file = new URL("../.env", import.meta.url);
if (existsSync(file)) {
  for (const [, name] of readFileSync(file, "utf8").matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/gm)) delete process.env[name!];
}

Object.assign(process.env, {
  API_KEY: "test-key-test-key-test-key-test-key",
  NAVIDROME_URL: "http://navidrome.invalid", NAVIDROME_USERNAME: "x", NAVIDROME_PASSWORD: "x",
  SLSKD_URL: "http://slskd.invalid", SLSKD_API_KEY: "x", LISTENBRAINZ_TOKEN: "secret-token",
});

/**
 * Tests never reach the internet: whatever they need from it, they stand in for themselves by replacing `fetch`.
 * Everything else is "not found". It is an answer and not an error, because an error would count as
 * "MusicBrainz is down", which the app remembers for the tests that follow.
 */
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
