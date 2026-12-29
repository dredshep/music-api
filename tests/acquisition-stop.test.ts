import { expect, test } from "bun:test";

process.env.DATABASE_PATH = ":memory:";
import { resetConfigForTests } from "../src/config";
import { getDb, initDatabase } from "../src/db/database";
import { createAcquisition, getAcquisition, setCurrentAttempt } from "../src/db/repositories/acquisitions";
import { createCandidate } from "../src/db/repositories/candidates";
import { createJobFiles } from "../src/db/repositories/job-files";
import { createJob, updateJobStatus } from "../src/db/repositories/jobs";
import { createSearch } from "../src/db/repositories/searches";
import { acquisitionOfJob, advanceActiveAcquisitions, stopAcquisitionOfJob } from "../src/services/acquisition-service";
resetConfigForTests();
initDatabase();

function setup(ttlMinutes = 60) {
  const search = createSearch({ artist: "Opeth", title: crypto.randomUUID(), releaseType: "track", ttlMinutes } as never);
  const candidate = (peer: string) => createCandidate({ searchId: search.id, peer, remoteDirectory: `Music\\${peer}`, displayRelease: "Opeth - Song", format: "FLAC", ttlMinutes, score: 1, files: [{ filename: "Song.flac", size: 1, kind: "audio" }] } as never);
  const [first, second] = [candidate("one"), candidate("two")];
  const acquisition = createAcquisition({ artist: "Opeth", title: search.title, releaseType: "track", searchId: search.id, maxSourceAttempts: 5 });
  const job = createJob({ candidateId: first.id, artist: "Opeth", releaseTitle: search.title, peer: "one", remoteDirectory: "Music" } as never);
  createJobFiles([{ jobId: job.id, logicalFilename: "Song.flac", remoteFilename: "Song.flac", size: 1, kind: "audio", peer: "one" }]);
  setCurrentAttempt({ acquisitionId: acquisition.id, candidateId: first.id, jobId: job.id, peer: "one" });
  return { acquisition, job, second };
}

test("a cancelled download does not go looking for another source", async () => {
  const { acquisition, job } = setup();
  updateJobStatus(job.id, "cancelled");
  stopAcquisitionOfJob(job.id);
  await advanceActiveAcquisitions();
  const after = getAcquisition(acquisition.id)!;
  expect(after.status).toBe("failed");
  expect(after.last_error).toBe("cancelled");
  expect(after.source_attempts).toBe(1);
  expect(acquisitionOfJob(job.id)).toMatchObject({ status: "failed", current: true, attempt: 1, max_attempts: 5 });
});

test("sources that ran out of date end the acquisition instead of blocking it forever", async () => {
  const { acquisition, job } = setup();
  getDb().query("UPDATE candidates SET expires_at=?").run(new Date(Date.now() - 1000).toISOString());
  getDb().query("UPDATE download_job_files SET status='failed', last_error='Completed, TimedOut' WHERE job_id=?").run(job.id);
  updateJobStatus(job.id, "failed");
  await advanceActiveAcquisitions();
  expect(getAcquisition(acquisition.id)).toMatchObject({ status: "failed", last_error: "candidate_pool_exhausted" });
});
