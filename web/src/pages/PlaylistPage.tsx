import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams } from "react-router";
import { api, ApiError } from "../api";
import ProviderBadge from "../components/ProviderBadge";
import TrackTable from "../components/TrackTable";
import { useTasks } from "../tasks";
import type { NormalizedPlaylist, NormalizedTrack } from "../types";

export default function PlaylistPage() {
  const { id = "" } = useParams<{ id: string }>();
  return <Playlist key={id} id={id} />;
}

function Playlist({ id }: { id: string }) {
  const [playlist, setPlaylist] = useState<NormalizedPlaylist | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [matching, setMatching] = useState(false);
  const [openEdits, setOpenEdits] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const pendingOps = openEdits > 0 || deleting;
  const navigate = useNavigate();
  const { refresh, setActiveKey } = useTasks();
  const { t } = useTranslation(["playlist", "common"]);

  function handleLoadError(err: unknown) {
    if (err instanceof ApiError && err.status === 404) {
      setNotFound(true);
    } else {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    setActiveKey(id);
  }, [id, setActiveKey]);

  useEffect(() => {
    let cancelled = false;
    api.getPlaylist(id).then(
      (updated) => {
        if (!cancelled) setPlaylist(updated);
      },
      (err) => {
        if (!cancelled) handleLoadError(err);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [id, loadAttempt]);

  // Count drafts through save completion, including failed saves awaiting retry.
  const handleEditingChange = useCallback((editing: boolean) => {
    setOpenEdits((count) => count + (editing ? 1 : -1));
  }, []);

  async function handleUpdateTrack(idx: number, patch: Partial<NormalizedTrack>) {
    const updated = await api.updateTrack(id, idx, patch);
    setPlaylist((prev) => {
      if (!prev) return prev;
      const tracks = prev.tracks.slice();
      tracks[idx] = updated;
      return { ...prev, tracks };
    });
  }

  async function handleDelete(indices: number[]) {
    setDeleting(true);
    try {
      await api.deleteTracks(id, indices);
      // Once deletion succeeds, retry only the read, never the stale indices.
      try {
        const updated = await api.getPlaylist(id);
        setPlaylist(updated);
      } catch (err) {
        setPlaylist(null);
        handleLoadError(err);
      }
      void refresh();
    } finally {
      setDeleting(false);
    }
  }

  async function startMatch() {
    if (!playlist || matching || pendingOps) return;
    setMatchError(null);
    setMatching(true);
    try {
      await api.runMatch(id);
      await refresh();
      navigate(`/match/${encodeURIComponent(id)}`);
    } catch (err) {
      setMatchError(err instanceof Error ? err.message : String(err));
    } finally {
      setMatching(false);
    }
  }

  if (notFound) {
    return (
      <div className="text-slate-400">
        {t("notFound")}{" "}
        <Link to="/" className="rounded text-indigo-300 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
          {t("fetchOne")}
        </Link>
      </div>
    );
  }

  if (loadError) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm wrap-anywhere text-red-200">
        <span>{t("loadFailed")} {loadError}</span>
        <button
          type="button"
          onClick={() => {
            setLoadError(null);
            setLoadAttempt((n) => n + 1);
          }}
          className="rounded-md border border-slate-600 bg-slate-800 px-3 py-1.5 text-slate-100 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          {t("common:actions.retry")}
        </button>
      </div>
    );
  }

  if (!playlist) {
    return <div className="text-slate-400">{t("loading")}</div>;
  }

  return (
    <div className="space-y-6">
      <div className="sticky top-14 z-20 -mx-4 border-b border-slate-700 bg-slate-900/95 px-4 py-3 backdrop-blur">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            {playlist.coverUrl ? (
              <img
                src={playlist.coverUrl}
                alt=""
                className="h-14 w-14 flex-shrink-0 rounded-md object-cover"
              />
            ) : (
              <div className="h-14 w-14 flex-shrink-0 rounded-md bg-slate-700" />
            )}
            <div className="min-w-0">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h1 className="truncate text-xl font-semibold text-white">
                  {playlist.name ?? t("untitled")}
                </h1>
                <ProviderBadge provider={playlist.provider} />
              </div>
              {playlist.description && (
                <p className="mt-1 line-clamp-1 text-sm text-slate-400">
                  {playlist.description}
                </p>
              )}
              <p className="mt-1 text-sm text-slate-400 tabular-nums">
                {t("trackCount", { count: playlist.tracks.length })}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap justify-start gap-2 sm:flex-shrink-0 sm:justify-end">
            <button
              type="button"
              onClick={startMatch}
              disabled={matching || pendingOps}
              className="rounded-md bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
            >
              {matching ? t("matching") : t("matchToApple")}
            </button>
          </div>
        </div>
        {matchError && (
          <div role="alert" className="mt-2 max-h-28 overflow-y-auto rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm wrap-anywhere text-red-200">
            {t("matchFailed")} {matchError}
          </div>
        )}
      </div>

      <TrackTable
        tracks={playlist.tracks}
        matching={matching}
        deleting={deleting}
        editing={openEdits > 0}
        onEditingChange={handleEditingChange}
        onUpdateTrack={handleUpdateTrack}
        onDeleteIndices={handleDelete}
      />
    </div>
  );
}
