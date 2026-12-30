import { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NormalizedTrack } from "../types";
import TrackRow from "./TrackRow";

type Props = {
  tracks: NormalizedTrack[];
  matching: boolean;
  deleting: boolean;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  onUpdateTrack: (idx: number, patch: Partial<NormalizedTrack>) => Promise<void>;
  onDeleteIndices: (indices: number[]) => Promise<void>;
};

export default function TrackTable({
  tracks,
  matching,
  deleting,
  editing,
  onEditingChange,
  onUpdateTrack,
  onDeleteIndices,
}: Props) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const promptId = useId();
  const { t } = useTranslation(["playlist", "common"]);
  const locked = matching || deleting || confirming;
  const allSelected = tracks.length > 0 && selected.size === tracks.length;
  const rowKeys = useMemo(() => {
    const occurrences = new Map<string, number>();
    return tracks.map(({ source }) => {
      const song = `${source.provider}:${source.songId ?? ""}`;
      const occurrence = occurrences.get(song) ?? 0;
      occurrences.set(song, occurrence + 1);
      return `${song}:${occurrence}`;
    });
  }, [tracks]);

  function cancelDelete() {
    setConfirming(false);
    requestAnimationFrame(() => deleteButton.current?.focus());
  }

  function toggleOne(idx: number) {
    setDeleteError(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) {
        next.delete(idx);
      } else {
        next.add(idx);
      }
      return next;
    });
  }

  function toggleAll() {
    setDeleteError(null);
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(tracks.map((_, i) => i)));
    }
  }

  async function deleteSelected() {
    if (!confirming || editing || matching || deleting || selected.size === 0) return;
    setConfirming(false);
    try {
      await onDeleteIndices([...selected].sort((a, b) => a - b));
      setSelected(new Set());
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
      requestAnimationFrame(() => deleteButton.current?.focus());
    }
  }

  return (
    <div className="rounded-lg border border-slate-700 bg-slate-800">
      {selected.size > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-700 px-4 py-2 text-sm tabular-nums"
          onKeyDown={(e) => {
            if (confirming && e.key === "Escape") cancelDelete();
          }}
        >
          {confirming ? (
            <>
              <span id={promptId}>{t("deletePrompt", { count: selected.size })}</span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  autoFocus
                  aria-describedby={promptId}
                  onClick={cancelDelete}
                  className="rounded-md border border-slate-600 px-3 py-1.5 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  {t("common:actions.cancel")}
                </button>
                <button
                  type="button"
                  aria-describedby={promptId}
                  disabled={matching || deleting || editing}
                  onClick={deleteSelected}
                  className="rounded-md bg-red-600 px-3 py-1.5 font-medium text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
                >
                  {t("confirmDelete")}
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="text-slate-300">{t("selectedCount", { count: selected.size })}</span>
              <button
                ref={deleteButton}
                type="button"
                onClick={() => {
                  setDeleteError(null);
                  setConfirming(true);
                }}
                disabled={locked || editing}
                className="rounded-md bg-red-600 px-3 py-1.5 font-medium text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
              >
                {deleting ? t("deleting") : t("deleteSelected")}
              </button>
            </>
          )}
          {deleteError && (
            <div role="alert" className="w-full rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 wrap-anywhere text-red-200">
              {t("deleteFailed")} {deleteError}
            </div>
          )}
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead className="bg-slate-800 text-xs uppercase tracking-wide text-slate-400">
            <tr>
              <th className="px-3 py-2 w-10">
                <input
                  type="checkbox"
                  disabled={locked || tracks.length === 0}
                  className="h-4 w-4 accent-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                  checked={allSelected}
                  onChange={toggleAll}
                  aria-label={t("selectAll")}
                />
              </th>
              <th className="px-3 py-2 w-12">#</th>
              <th className="px-3 py-2">{t("headers.name")}</th>
              <th className="px-3 py-2">{t("headers.artists")}</th>
              <th className="px-3 py-2">{t("headers.album")}</th>
              <th className="px-3 py-2">{t("headers.albumArtist")}</th>
            </tr>
          </thead>
          <tbody>
            {tracks.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-3 py-10 text-center text-sm text-slate-400"
                >
                  {t("noTracks")}
                </td>
              </tr>
            ) : (
              tracks.map((track, i) => (
                <TrackRow
                  key={rowKeys[i]}
                  track={track}
                  disabled={locked}
                  onEditingChange={onEditingChange}
                  index={i}
                  selected={selected.has(i)}
                  onToggleSelect={() => toggleOne(i)}
                  onSave={(patch) => onUpdateTrack(i, patch)}
                />
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
