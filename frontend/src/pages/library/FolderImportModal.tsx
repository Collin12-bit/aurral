import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { lazy, Suspense, useState, type FormEvent } from "react";
import { DotLoader } from "../../components/DotLoader";
import { AlertCircle, Folder } from "../../components/icons";
import { ModalShell } from "../../components/PlaylistModals";
import { libraryAlbumsClient } from "../../utils/api/clients/libraryAlbums.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import type { LibraryAlbum } from "../../utils/libraryPageData.ts";
import { formatDuration } from "./libraryShared.tsx";

const DownloadFolderPickerModal = lazy(
  () => import("../../components/DownloadFolderPickerModal.tsx"),
);

const folderImport = libraryAlbumsClient.albums[":albumId"]["folder-import"];
const LENGTH_WARNING_MS = 5000;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function lengthNote(trackMs: number | null, fileMs: number | null) {
  if (!trackMs || !fileMs) return "";
  const difference = Math.round((fileMs - trackMs) / 1000);
  if (Math.abs(difference) * 1000 < LENGTH_WARNING_MS) return "";
  return `${difference > 0 ? "+" : "−"}${Math.abs(difference)}s`;
}

function rowNote(row: {
  downloading: boolean;
  durationMs: number | null;
  file: { durationMs: number | null } | null;
}) {
  if (row.downloading) return "Downloading";
  return row.file ? lengthNote(row.durationMs, row.file.durationMs) : "";
}

export type FolderImportResult = { imported: number; failed: { title: string; error: string }[] };

export function FolderImportModal({
  album,
  onClose,
  onImported,
}: {
  album: LibraryAlbum;
  onClose: () => void;
  onImported: (result: FolderImportResult) => void;
}) {
  const albumId = String(album.id);
  const [pathInput, setPathInput] = useState("");
  const [folder, setFolder] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [skipped, setSkipped] = useState<Set<string>>(() => new Set());

  const plan = useQuery({
    queryKey: ["library", "album-folder-import", albumId, folder],
    enabled: !!folder,
    retry: false,
    queryFn: () =>
      parseResponse(folderImport.$get({ param: { albumId }, query: { path: folder } })),
  });

  const rows = plan.data?.tracks ?? [];
  const picks = rows.flatMap((row) =>
    row.file && !row.downloading && !skipped.has(row.trackId)
      ? [{ trackId: row.trackId, path: row.file.path }]
      : [],
  );

  const importFiles = useMutation({
    mutationFn: () =>
      parseResponse(
        folderImport.$post({ param: { albumId }, json: { path: folder, files: picks } }),
      ),
    onSuccess: ({ results }) => {
      const titles = new Map(rows.map((row) => [row.trackId, row.title]));
      onImported({
        imported: results.filter((result) => result.ok).length,
        failed: results.flatMap((result) =>
          result.ok
            ? []
            : [
                {
                  title: titles.get(result.trackId) || "Track",
                  error: result.error || "Could not import",
                },
              ],
        ),
      });
    },
  });

  const choose = (path: string) => {
    setPathInput(path);
    setFolder(path.trim());
    setSkipped(new Set());
  };

  const submitPath = (event: FormEvent) => {
    event.preventDefault();
    choose(pathInput);
  };

  const toggle = (trackId: string, checked: boolean) =>
    setSkipped((current) => {
      const next = new Set(current);
      if (checked) next.delete(trackId);
      else next.add(trackId);
      return next;
    });

  const busy = importFiles.isPending;

  const renderPlan = () => {
    if (!folder) return null;
    if (plan.isPending) {
      return (
        <div className="match-modal__state">
          <DotLoader size="sm" label="Reading folder" />
        </div>
      );
    }
    if (plan.isError) {
      return (
        <div className="match-modal__state" role="alert">
          <AlertCircle className="artist-icon-sm" aria-hidden="true" />
          <span>{getApiErrorMessage(plan.error, "Couldn't read that folder")}</span>
        </div>
      );
    }
    if (rows.length === 0) {
      return <div className="match-modal__state">This album has every track already.</div>;
    }
    const { ownedFiles, unusedFiles, truncated } = plan.data;
    const multiDisc = rows.some((row) => row.discNumber > 1);
    const notes = [
      ownedFiles.length ? `${plural(ownedFiles.length, "file")} for tracks you have` : "",
      unusedFiles.length ? `${plural(unusedFiles.length, "file")} not matched` : "",
      truncated ? "only the first 300 files were read" : "",
    ].filter(Boolean);
    return (
      <>
        <ul className="folder-import__list">
          {rows.map((row) => {
            const note = rowNote(row);
            return (
              <li key={row.trackId}>
                <label className="folder-import__row">
                  <input
                    type="checkbox"
                    className="artist-checkbox"
                    checked={!!row.file && !row.downloading && !skipped.has(row.trackId)}
                    disabled={!row.file || row.downloading || busy}
                    onChange={(event) => toggle(row.trackId, event.target.checked)}
                  />
                  <span className="match-modal__text">
                    <span className="match-modal__title">
                      {multiDisc ? `${row.discNumber}-${row.trackNumber}` : row.trackNumber}{" "}
                      {row.title}
                    </span>
                    <span className="match-modal__detail">
                      {row.file ? row.file.name : "No file found"}
                    </span>
                  </span>
                  <span className="folder-import__meta">
                    {note || formatDuration(row.file?.durationMs ?? row.durationMs)}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        {notes.length ? <p className="folder-import__note">Skipped {notes.join(", ")}.</p> : null}
      </>
    );
  };

  return (
    <>
      <ModalShell
        open
        className="match-modal folder-import"
        title="Fill from a folder"
        description={`Import the files ${album.title || "this album"} is missing. The folder is left as it is.`}
        onClose={onClose}
        disableClose={busy}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => importFiles.mutate()}
              disabled={busy || picks.length === 0}
            >
              {busy ? <DotLoader size="sm" label={null} /> : null}
              {picks.length ? `Import ${plural(picks.length, "track")}` : "Import"}
            </button>
          </>
        }
      >
        <div className="match-modal__body">
          <form className="folder-import__path" onSubmit={submitPath}>
            <input
              type="text"
              value={pathInput}
              onChange={(event) => setPathInput(event.target.value)}
              className="input input--tall"
              placeholder="/data/downloads/Album"
              aria-label="Folder"
              disabled={busy}
              spellCheck={false}
              autoComplete="off"
              autoFocus
            />
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setBrowsing(true)}
              disabled={busy}
            >
              <Folder className="artist-icon-sm" aria-hidden="true" />
              Browse
            </button>
          </form>
          {renderPlan()}
          {importFiles.isError ? (
            <p className="artist-error-text" role="alert">
              {getApiErrorMessage(importFiles.error, "Could not import the files")}
            </p>
          ) : null}
        </div>
      </ModalShell>
      {browsing ? (
        <Suspense fallback={null}>
          <DownloadFolderPickerModal
            initialPath={folder}
            createOnConfirm={false}
            onCancel={() => setBrowsing(false)}
            onConfirm={(path) => {
              setBrowsing(false);
              choose(path);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
