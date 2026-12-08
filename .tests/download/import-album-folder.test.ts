import { test, beforeAll, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { listen, signedInAs } from "../helpers/honoApp.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  libraryStore,
  { downloadTracker },
  { downloadWorker },
  { api },
  { pairFolderFiles },
] = await setupIsolatedBackend(
  "import-album-folder",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/downloadJobs/importAlbumFolder.ts"),
);

const server = await listen(
  signedInAs({ id: 1, username: "test", role: "admin", permissions: {} }).route("/api", api),
);
const address = server.address();
assert.ok(address && typeof address !== "string");
const baseUrl = `http://127.0.0.1:${address.port}`;

const managedRoot = path.join(isolatedState.baseDir, "managed");
const rip = path.join(isolatedState.baseDir, "downloads", "completed");
const originalSettings = dbOps.getSettings();
const originalWorkerStart = downloadWorker.start;

beforeAll(async () => {
  await fs.mkdir(managedRoot, { recursive: true });
  downloadWorker.start = async () => {};
});

beforeEach(async () => {
  downloadTracker.clearAll();
  resetDatabase(db);
  dbOps.updateSettings({ ...originalSettings, downloadFolderPath: managedRoot });
  await fs.rm(rip, { recursive: true, force: true });
});

afterAll(async () => {
  downloadWorker.start = originalWorkerStart;
  dbOps.updateSettings(originalSettings);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanupIsolatedState(isolatedState);
});

const TRACKS = [
  { disc: 1, number: 1, title: "Opening", seconds: 2 },
  { disc: 1, number: 2, title: "Interlude", seconds: 2 },
  { disc: 2, number: 1, title: "Second Disc Song", seconds: 3 },
] as const;

// An album whose first track the Library already has, and two it is missing.
async function addAlbum() {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:folder-artist",
    mbid: "folder-artist",
    name: "Folder Artist",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:folder-album",
    releaseGroupMbid: "folder-album",
    artistId: artist.id,
    title: "Folder Album",
    releaseDate: "2007-09-01",
    metadata: { librarySource: "aurral" },
  });
  const trackIds = [];
  for (const entry of TRACKS) {
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `track:folder:${entry.title}`,
      title: entry.title,
      artistName: "Folder Artist",
      metadata: { durationMs: entry.seconds * 1000 },
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      discNumber: entry.disc,
      trackNumber: entry.number,
    });
    trackIds.push(String(track.id));
  }
  const owned = path.join(managedRoot, "Folder Artist", "Folder Album", "01 - Opening.flac");
  await fs.mkdir(path.dirname(owned), { recursive: true });
  await writeFlacFixture(owned, { title: "Opening" }, { seconds: 2 });
  libraryStore.upsertLibraryMediaFile({
    scanId: undefined,
    trackId: Number(trackIds[0]),
    albumId: album.id,
    source: "aurral",
    path: owned,
  });
  return { albumId: String(album.id), trackIds };
}

// A rip with a disc folder per CD, untagged positions on the second disc, and
// another album's file sharing the folder.
async function writeRip() {
  await writeFlacFixture(
    path.join(rip, "CD 01", "01 Opening.flac"),
    { title: "Opening", track: 1, disc: 1 },
    { seconds: 2 },
  );
  await writeFlacFixture(
    path.join(rip, "CD 01", "02 Interlude.flac"),
    { title: "Interlude", track: 2, disc: 1 },
    { seconds: 2 },
  );
  await writeFlacFixture(path.join(rip, "CD 02", "01 Second Disc Song.flac"), {}, { seconds: 3 });
  await writeFlacFixture(
    path.join(rip, "CD 02", "02 - Another Album, No. 27.flac"),
    { title: "Another Album, No. 27", track: 2, disc: 2 },
    { seconds: 2 },
  );
}

const plan = (albumId: string, folder: string) =>
  fetch(
    `${baseUrl}/api/library/albums/${albumId}/folder-import?path=${encodeURIComponent(folder)}`,
  );

const importFiles = (albumId: string, files: { trackId: string; path: string }[]) =>
  fetch(`${baseUrl}/api/library/albums/${albumId}/folder-import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: rip, files }),
  });

type Plan = {
  tracks: {
    trackId: string;
    title: string;
    downloading: boolean;
    file: { path: string; name: string } | null;
  }[];
  ownedFiles: string[];
  unusedFiles: string[];
};

test("pairs a rip's files with the album's missing tracks across disc folders", async () => {
  const { albumId, trackIds } = await addAlbum();
  await writeRip();

  const response = await plan(albumId, rip);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as Plan;

  assert.deepEqual(
    body.tracks.map((track) => [track.trackId, track.file?.name ?? null]),
    [
      [trackIds[1], path.join("CD 01", "02 Interlude.flac")],
      [trackIds[2], path.join("CD 02", "01 Second Disc Song.flac")],
    ],
  );
  assert.deepEqual(body.ownedFiles, [path.join("CD 01", "01 Opening.flac")]);
  assert.deepEqual(body.unusedFiles, [path.join("CD 02", "02 - Another Album, No. 27.flac")]);
});

test("a file whose length differs from the release still pairs at its position", () => {
  const { pairs, unassignedTrackIndexes } = pairFolderFiles(
    [
      {
        id: "1",
        title: "Symphony no. 1: I. Lento",
        trackNumber: 1,
        discNumber: 1,
        durationMs: 403_466,
      },
    ],
    [
      {
        path: "/rip/01.flac",
        name: "01.flac",
        title: "Symphony No.1 - I Lento",
        trackNumber: 1,
        discNumber: 1,
        durationMs: 396_000,
      },
    ],
  );
  assert.deepEqual(unassignedTrackIndexes, []);
  assert.equal(pairs[0]?.fileIndex, 0);
});

test("imports the confirmed files into the album and leaves the rip in place", async () => {
  const { albumId, trackIds } = await addAlbum();
  await writeRip();
  const body = (await (await plan(albumId, rip)).json()) as Plan;
  const files = body.tracks.flatMap((track) =>
    track.file ? [{ trackId: track.trackId, path: track.file.path }] : [],
  );

  const response = await importFiles(albumId, files);
  assert.equal(response.status, 200, await response.clone().text());
  const { results } = (await response.json()) as { results: { trackId: string; ok: boolean }[] };
  assert.deepEqual(
    results.map((result) => [result.trackId, result.ok]),
    [
      [trackIds[1], true],
      [trackIds[2], true],
    ],
  );

  const jobs = downloadTracker.getPlaylistSummaries("library", ["done"]);
  assert.deepEqual(jobs.map((job) => job.trackName).sort(), ["Interlude", "Second Disc Song"]);
  for (const job of jobs) {
    const finalPath = downloadTracker.getJob(job.id)?.finalPath;
    assert.ok(finalPath?.startsWith(managedRoot), finalPath ?? "no path");
    assert.ok(finalPath);
    await fs.access(finalPath);
  }
  await fs.access(path.join(rip, "CD 02", "01 Second Disc Song.flac"));
});

test("leaves a track Aurral is still downloading for its download to finish", async () => {
  const { albumId, trackIds } = await addAlbum();
  await writeRip();
  const jobId = downloadTracker.addJob(
    {
      artistName: "Folder Artist",
      trackName: "Interlude",
      albumName: "Folder Album",
      albumMbid: "folder-album",
    },
    "library",
  );
  assert.ok(jobId);

  const body = (await (await plan(albumId, rip)).json()) as Plan;
  assert.equal(body.tracks.find((track) => track.trackId === trackIds[1])?.downloading, true);

  const file = body.tracks.find((track) => track.trackId === trackIds[1])?.file;
  assert.ok(file);
  const response = await importFiles(albumId, [{ trackId: trackIds[1]!, path: file.path }]);
  const { results } = (await response.json()) as { results: { ok: boolean; error?: string }[] };
  assert.equal(results[0]?.ok, false);
  assert.match(results[0]?.error ?? "", /still downloading/);
  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
});

test("refuses a file outside the chosen folder", async () => {
  const { albumId, trackIds } = await addAlbum();
  await writeRip();
  const outside = path.join(isolatedState.baseDir, "elsewhere", "02 Interlude.flac");
  await writeFlacFixture(outside, { title: "Interlude" }, { seconds: 2 });

  const response = await importFiles(albumId, [{ trackId: trackIds[1]!, path: outside }]);
  const { results } = (await response.json()) as { results: { ok: boolean }[] };
  assert.equal(results[0]?.ok, false);
  assert.equal(downloadTracker.getPlaylistSummaries("library", ["done"]).length, 0);
});
