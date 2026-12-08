import fs from "fs/promises";
import path from "path";
import { parseFile } from "../musicMetadata.ts";
import { downloadTracker, type DownloadJob } from "./downloadTracker.ts";
import { canLinkLibraryFile } from "./linkLibraryFile.ts";
import { importDiskFileToJob, type ImportDiskFileResult } from "./importDiskFile.ts";
import { isDownloadOwnerProcess, requestDownloadOwner } from "./downloadOwnerClient.ts";
import { ACTIVE_JOB_STATUSES, findAlbumJobs, jobMatchesTrack } from "../albumJobs.ts";
import { libraryAlbumForReference, libraryTracksForAlbum } from "../library/read.ts";
import { isPathInsideRoot, resolveDownloadRoot } from "../downloadPaths.ts";
import { AUDIO_EXTENSIONS } from "../libraryFileScanner.ts";
import { resolveLocalPath } from "../pathMappings.ts";
import {
  comparePosition,
  pairTracksWithFiles,
  titleSimilarity,
} from "../trackMatching/nativeMatcher.ts";
import { discFolderNumber } from "../trackMatching/titleText.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";

// An album's missing tracks can be filled from a folder of the admin's own
// files, such as a CD rip. Aurral pairs the files with the album's tracks for
// the admin to confirm, then imports each confirmed file the way a file chosen
// for one track in Manual Search is imported: copied in and tagged, with the
// original left where it is, and no download source asked.

const MAX_FILES = 300;
const MAX_DEPTH = 3;
const TITLE_MATCH = 0.8;
const LENGTH_WINDOW_MS = 30_000;

export type FolderFile = {
  path: string;
  name: string;
  title: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  durationMs: number | null;
};

export type AlbumTrackSlot = {
  id: string;
  title: string;
  trackNumber: number;
  discNumber: number;
  durationMs: number | null;
};

export type TrackPairing = { trackIndex: number; fileIndex: number; score: number };

type FolderResult<Value> =
  | ({ ok: true } & Value)
  | { ok: false; status: 400 | 404 | 409; error: string };

const isAudioFile = (name: string) => AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase());
const positive = (value: unknown) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

// "07 Prometheus", "07 - Prometheus", "1-07 Prometheus" and "107 Prometheus"
// carry their position in the name when the tags don't.
function positionFromName(name: string) {
  const match = /^\s*(?:(\d{1,2})[-.](\d{1,3})|(\d{1,3}))\b/u.exec(path.parse(name).name);
  if (!match) return { trackNumber: null, discNumber: null };
  if (match[1]) return { trackNumber: positive(match[2]), discNumber: positive(match[1]) };
  return { trackNumber: positive(match[3]), discNumber: null };
}

const titleFromName = (name: string) =>
  path
    .parse(name)
    .name.replace(/^\s*\d{1,3}(?:[-.]\d{1,3})?\s*(?:[-–—._]\s*)?/u, "")
    .trim() || null;

async function validateFolder(requestedPath: string): Promise<FolderResult<{ path: string }>> {
  const raw = String(requestedPath || "").trim();
  if (!raw || !path.isAbsolute(raw)) {
    return { ok: false, status: 400, error: "Enter the full path of the folder." };
  }
  const folder = path.resolve(resolveLocalPath(raw));
  const stat = await fs.stat(folder).catch(() => null);
  if (!stat) {
    return {
      ok: false,
      status: 404,
      error: "Aurral cannot find that folder. Check the path, or add a path mapping for it.",
    };
  }
  if (!stat.isDirectory()) return { ok: false, status: 400, error: "Choose a folder." };
  if (isPathInsideRoot(folder, path.resolve(resolveDownloadRoot()))) {
    return { ok: false, status: 409, error: "That folder is already in the Library folder." };
  }
  return { ok: true, path: folder };
}

async function listAudioFiles(folder: string) {
  const found: { path: string; discFolder: string | null }[] = [];
  const walk = async (dir: string, depth: number, discFolder: string | null) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { numeric: true }),
    );
    for (const entry of entries) {
      if (found.length >= MAX_FILES || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && isAudioFile(entry.name)) {
        found.push({ path: full, discFolder });
      } else if (entry.isDirectory() && depth < MAX_DEPTH) {
        await walk(full, depth + 1, depth === 0 ? entry.name : discFolder);
      }
    }
  };
  await walk(folder, 0, null);
  return found;
}

async function readFolderFile(
  file: { path: string; discFolder: string | null },
  albumTitle: string,
): Promise<FolderFile> {
  const name = path.basename(file.path);
  const fromName = positionFromName(name);
  const folderDisc = file.discFolder
    ? discFolderNumber(file.discFolder, { album: albumTitle })
    : null;
  try {
    const { common, format } = await parseFile(file.path, { duration: true });
    return {
      path: file.path,
      name,
      title: common.title?.trim() || titleFromName(name),
      trackNumber: positive(common.trackNumber) ?? fromName.trackNumber,
      discNumber: positive(common.discNumber) ?? folderDisc ?? fromName.discNumber,
      durationMs: format.duration ? Math.round(format.duration * 1000) : null,
    };
  } catch {
    return {
      path: file.path,
      name,
      title: titleFromName(name),
      trackNumber: fromName.trackNumber,
      discNumber: folderDisc ?? fromName.discNumber,
      durationMs: null,
    };
  }
}

// Each track may take a file at its disc and track position or with its
// title. A file at another position needs its title to agree. The admin
// confirms every pair, so a length that differs from the release only lowers
// the score and is shown, instead of ruling the file out.
export function pairFolderFiles(tracks: AlbumTrackSlot[], files: FolderFile[]) {
  const edges = tracks.map((track) =>
    files.flatMap((file, fileIndex) => {
      const position = comparePosition(track, file);
      const title = titleSimilarity(track.title, file.title);
      if (position !== "same" && title < TITLE_MATCH) return [];
      const length =
        track.durationMs && file.durationMs
          ? 1 -
            Math.min(Math.abs(track.durationMs - file.durationMs), LENGTH_WINDOW_MS) /
              LENGTH_WINDOW_MS
          : 0;
      return [{ fileIndex, score: (position === "same" ? 2 : 0) + title + length }];
    }),
  );
  return pairTracksWithFiles(edges, files.length);
}

const jobInput = (
  album: NonNullable<ReturnType<typeof libraryAlbumForReference>>,
  tracks: ReturnType<typeof libraryTracksForAlbum>,
  track: ReturnType<typeof libraryTracksForAlbum>[number],
) => ({
  artistName: album.artistName || "Unknown Artist",
  trackName: track.title,
  albumName: album.title,
  artistMbid: album.artistMbid,
  albumMbid: album.releaseGroupMbid || album.mbid,
  releaseMbid: album.mbid,
  trackMbid: track.mbid,
  releaseYear: album.releaseDate ? String(album.releaseDate).slice(0, 4) : null,
  durationMs: track.length,
  trackNumber: track.trackNumber,
  discNumber: track.discNumber,
  albumTrackCount: tracks.length,
  albumTrackTitles: tracks.map((entry) => entry.title).filter(Boolean),
  reason: "Filled from a folder",
});

const trackJobs = (
  album: NonNullable<ReturnType<typeof libraryAlbumForReference>>,
  track: { mbid: string | null; title: string },
) =>
  findAlbumJobs([album.releaseGroupMbid, album.mbid]).filter((job) =>
    jobMatchesTrack(job, { mbid: track.mbid, title: track.title }),
  );

const isDownloading = (jobs: DownloadJob[]) =>
  jobs.some((job) => ACTIVE_JOB_STATUSES.has(job.status));

export async function planAlbumFolderImport(albumId: string, requestedPath: string) {
  const album = libraryAlbumForReference(albumId);
  if (!album) return { ok: false as const, status: 404 as const, error: "Album not found" };
  const folder = await validateFolder(requestedPath);
  if (!folder.ok) return folder;

  const tracks = libraryTracksForAlbum(albumId);
  const listed = await listAudioFiles(folder.path);
  const files: FolderFile[] = [];
  for (const file of listed) files.push(await readFolderFile(file, album.title));

  const slots: AlbumTrackSlot[] = tracks.map((track) => ({
    id: track.id,
    title: track.title,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    durationMs: track.length,
  }));
  const { pairs, unassignedFileIndexes } = pairFolderFiles(slots, files);
  const fileForTrack = new Map(pairs.map((pair) => [pair.trackIndex, files[pair.fileIndex]]));
  const relative = (index: number) => path.relative(folder.path, files[index]?.path ?? "");

  return {
    ok: true as const,
    folder: folder.path,
    truncated: listed.length >= MAX_FILES,
    tracks: tracks.flatMap((track, index) => {
      if (track.available) return [];
      const file = fileForTrack.get(index) ?? null;
      return [
        {
          trackId: track.id,
          title: track.title,
          trackNumber: track.trackNumber,
          discNumber: track.discNumber,
          durationMs: track.length,
          downloading: isDownloading(trackJobs(album, track)),
          file: file
            ? {
                path: file.path,
                name: path.relative(folder.path, file.path),
                durationMs: file.durationMs,
              }
            : null,
        },
      ];
    }),
    ownedFiles: pairs
      .filter((pair) => tracks[pair.trackIndex]?.available)
      .map((pair) => relative(pair.fileIndex)),
    unusedFiles: unassignedFileIndexes.map(relative),
  };
}

// A missing track keeps the job that already waits for it. One with none, or
// only a cancelled album job, gets a new job that waits without searching.
function jobForTrack(
  album: NonNullable<ReturnType<typeof libraryAlbumForReference>>,
  tracks: ReturnType<typeof libraryTracksForAlbum>,
  track: ReturnType<typeof libraryTracksForAlbum>[number],
): FolderResult<{ jobId: string }> {
  const jobs = trackJobs(album, track);
  if (isDownloading(jobs)) {
    return {
      ok: false,
      status: 409,
      error: "Aurral is still downloading this track. Cancel its download first.",
    };
  }
  const waiting = jobs.findLast((job) => canLinkLibraryFile(job));
  if (waiting) return { ok: true, jobId: waiting.id };
  const jobId = downloadTracker.addJob(jobInput(album, tracks, track), "library", {
    saved: true,
    cause: { kind: "request", playlistId: null },
  });
  return jobId
    ? { ok: true, jobId }
    : { ok: false, status: 400, error: "The track's details are incomplete." };
}

const importFile = (jobId: string, filePath: string): Promise<ImportDiskFileResult> =>
  isDownloadOwnerProcess()
    ? importDiskFileToJob(jobId, filePath)
    : requestDownloadOwner("importDiskFileToJob", [jobId, filePath], {
        timeoutMs: 10 * 60 * 1000,
      });

export async function importAlbumFolderFiles(
  albumId: string,
  requestedPath: string,
  picks: { trackId: string; path: string }[],
) {
  const album = libraryAlbumForReference(albumId);
  if (!album) return { ok: false as const, status: 404 as const, error: "Album not found" };
  const folder = await validateFolder(requestedPath);
  if (!folder.ok) return folder;
  const tracks = libraryTracksForAlbum(albumId);

  const results: { trackId: string; ok: boolean; error?: string }[] = [];
  for (const pick of picks) {
    const track = tracks.find((entry) => entry.id === String(pick.trackId));
    const filePath = path.resolve(resolveLocalPath(pick.path));
    if (!track || track.available) {
      results.push({ trackId: pick.trackId, ok: false, error: "This track isn't missing." });
      continue;
    }
    if (!isPathInsideRoot(filePath, folder.path) || !isAudioFile(filePath)) {
      results.push({
        trackId: pick.trackId,
        ok: false,
        error: "Choose an audio file in the folder.",
      });
      continue;
    }
    const job = jobForTrack(album, tracks, track);
    if (!job.ok) {
      results.push({ trackId: pick.trackId, ok: false, error: job.error });
      continue;
    }
    try {
      const imported = await importFile(job.jobId, filePath);
      results.push(
        imported.ok
          ? { trackId: pick.trackId, ok: true }
          : { trackId: pick.trackId, ok: false, error: imported.error },
      );
    } catch (error) {
      logger.warn("downloads", "Could not fill an album track from a folder", {
        albumId,
        trackId: pick.trackId,
        reason: safeLogDiagnostic(error),
      });
      results.push({ trackId: pick.trackId, ok: false, error: "Could not import the file." });
    }
  }
  logger.info("downloads", "Filled an album's missing tracks from a folder", {
    albumId,
    folder: folder.path,
    imported: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
  });
  return { ok: true as const, results };
}
