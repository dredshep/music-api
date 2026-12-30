import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
import { resetConfigForTests } from "../src/config";
import { initDatabase } from "../src/db/database";
import { listCatalogArtists, upsertCatalogArtist } from "../src/db/repositories/catalog";
import { formatErrorResponse } from "../src/middleware/errors";
import { catalogRoutes } from "../src/routes/catalog";

resetConfigForTests();
initDatabase();

const app = new Hono();
app.onError((error, c) => {
  const { status, body } = formatErrorResponse(error);
  return c.json(body, status as 400);
});
app.route("/", catalogRoutes);

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const artist = (n: number, name: string, disambiguation = "") => ({ id: id(n), name, "sort-name": name, disambiguation, type: "Group", country: "IS" });

/** Asks for a discography while MusicBrainz knows only these artists. */
async function ask(body: Record<string, unknown>, artists: unknown[]) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    if (String(input).includes("/artist?")) return Response.json({ artists, count: artists.length, offset: 0 });
    return new Response("{}", { status: 400 });
  }) as typeof fetch;
  const response = await app.request("/catalog/missing", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, error: ((await response.json()) as { error: { code: string; details?: { exact: boolean; artists: { name: string }[] } } }).error, urls };
}

describe("finding an artist by name", () => {
  test("with exact_name, a name nobody has brings the closest ones and saves none of them", async () => {
    const { status, error } = await ask({ artist: "Ramstein", exact_name: true }, [artist(1, "Rammstein"), artist(2, "Ram Stone")]);
    expect(status).toBe(409);
    expect(error.code).toBe("AMBIGUOUS_ARTIST");
    expect(error.details?.exact).toBe(false);
    expect(error.details?.artists.map((a) => a.name)).toEqual(["Rammstein", "Ram Stone"]);
    expect(listCatalogArtists()).toHaveLength(0);
  }, 15_000);

  test("artists who share the name are all offered, accents or not", async () => {
    const { status, error } = await ask({ artist: "bjork", exact_name: true }, [artist(3, "Björk", "singer"), artist(4, "Bjork", "band"), artist(5, "Bjørk Trio")]);
    expect(status).toBe(409);
    expect(error.details?.exact).toBe(true);
    expect(error.details?.artists.map((a) => a.name)).toEqual(["Björk", "Bjork"]);
  }, 15_000);

  test("one artist with the name is taken, accents or not", async () => {
    const { urls } = await ask({ artist: "Sigur Ros", exact_name: true }, [artist(6, "Sigur Rós"), artist(7, "Sigur")]);
    expect(urls.some((url) => url.includes("release-group") && url.includes(id(6)))).toBe(true);
  }, 15_000);

  test("a saved artist does not hide the others, but steps in when MusicBrainz is silent", async () => {
    upsertCatalogArtist({ mbid: id(1), name: "Nirvana" });
    const both = await ask({ artist: "Nirvana", exact_name: true }, [artist(1, "Nirvana", "grunge"), artist(2, "Nirvana", "60s band")]);
    expect(both.error.details?.artists).toHaveLength(2);

    upsertCatalogArtist({ mbid: id(3), name: "Low" });
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => { urls.push(String(input)); return new Response("{}", { status: 400 }); }) as typeof fetch;
    await app.request("/catalog/missing", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ artist: "Low", exact_name: true }) });
    expect(urls.some((url) => url.includes("release-group") && url.includes(id(3)))).toBe(true);
  }, 15_000);

  test("without it the first one is taken, as before", async () => {
    const { urls } = await ask({ artist: "Slipknott" }, [artist(8, "Slipknot"), artist(9, "Slip")]);
    expect(urls.some((url) => url.includes("release-group") && url.includes(id(8)))).toBe(true);
  }, 15_000);
});
