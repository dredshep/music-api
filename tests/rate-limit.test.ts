import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { authenticatedRateLimit, isUncountedMedia } from "../src/middleware/rate-limit";

function app() {
  const hono = new Hono();
  hono.use("/v1/*", authenticatedRateLimit());
  hono.all("/v1/*", (c) => c.text("ok"));
  return hono;
}

const from = (ip: string) => ({ headers: { "x-real-client-ip": ip } });

describe("authenticated rate limit", () => {
  test("covers and audio never use up the allowance", async () => {
    const hono = app();
    for (let i = 0; i < 1500; i++) {
      const response = await hono.request(`/v1/player/cover/al-${i}?size=300`, from("10.0.0.1"));
      expect(response.status).toBe(200);
    }
    expect((await hono.request("/v1/player/stream/song", from("10.0.0.1"))).status).toBe(200);
    expect((await hono.request("/v1/library/albums", from("10.0.0.1"))).status).toBe(200);
  });

  test("other calls still have a ceiling, and music keeps playing past it", async () => {
    const hono = app();
    let status = 200;
    for (let i = 0; i < 1201; i++) status = (await hono.request("/v1/library/albums", from("10.0.0.2"))).status;
    expect(status).toBe(429);
    expect((await hono.request("/v1/player/stream/song", from("10.0.0.2"))).status).toBe(200);
  });

  test("only reading media is exempt", () => {
    expect(isUncountedMedia("GET", "/v1/player/download/x")).toBe(true);
    expect(isUncountedMedia("POST", "/v1/player/stream/x")).toBe(false);
    expect(isUncountedMedia("GET", "/v1/player/song/x")).toBe(false);
    expect(isUncountedMedia("GET", "/v1/library/player/cover/x")).toBe(false);
  });
});
