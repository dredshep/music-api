import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetConfigForTests } from "../src/config";
import { remembered, slskdDb } from "../src/services/slskd-db-thread";

const home = mkdtempSync(path.join(tmpdir(), "music-api-slskd-"));
beforeAll(() => {
  const file = path.join(home, "transfers.db");
  const db = new Database(file, { create: true });
  db.exec("CREATE TABLE Transfers (Id TEXT, Username TEXT, Direction TEXT, Filename TEXT, Size INTEGER, StateDescription TEXT, Removed INTEGER, AverageSpeed REAL)");
  db.exec("INSERT INTO Transfers VALUES ('1','ann','Download','a.flac',100,'Completed, Succeeded',0,5),('2','bob','Upload','b.flac',300,'Completed, Succeeded',0,7),('3','bob','Upload','c.flac',1,'InProgress',0,0)");
  db.close();
  Object.assign(process.env, { SLSKD_TRANSFERS_DB_PATH: file, SLSKD_MESSAGING_DB_PATH: path.join(home, "none.db") });
  resetConfigForTests();
});
afterAll(() => { delete process.env.SLSKD_TRANSFERS_DB_PATH; delete process.env.SLSKD_MESSAGING_DB_PATH; resetConfigForTests(); rmSync(home, { recursive: true, force: true }); });

describe("slskd's databases on a thread of their own", () => {
  test("answers several questions at once", async () => {
    const [overview, messages, there] = await Promise.all([slskdDb.soulseekOverview(), slskdDb.isMessagingDbAvailable(), slskdDb.isTransfersDbAvailable()]);
    expect(overview?.overview.find((row) => row.direction === "Upload")).toEqual({ direction: "Upload", transfers: 1, bytes: 300, users: 1 });
    expect(overview?.averageUploadSpeed).toBe(7);
    expect([messages, there]).toEqual([false, true]);
  });
  test("a question that fails is an error for the one who asked, and the next one works", async () => {
    expect(slskdDb.transferHistory({ direction: "Upload", limit: 5 })).rejects.toThrow();
    expect((await slskdDb.stateBreakdown("Upload")).length).toBe(2);
  });
});

test("remembered: shows the last answer and counts again behind it", async () => {
  let n = 0;
  const count = remembered(async () => ++n, 10);
  expect(await Promise.all([count(), count()])).toEqual([1, 1]);
  await Bun.sleep(15);
  expect(await count()).toBe(1);
  await Bun.sleep(5);
  expect(await count()).toBe(2);
});
