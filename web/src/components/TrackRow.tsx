import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NormalizedTrack } from "../types";

const headers = {
  originalName: "headers.name",
  artists: "headers.artists",
  albumName: "headers.album",
  albumArtist: "headers.albumArtist",
} as const;

type EditableField = keyof typeof headers;

type Props = {
  track: NormalizedTrack;
  index: number;
  selected: boolean;
  disabled: boolean;
  onEditingChange: (editing: boolean) => void;
  onToggleSelect: () => void;
  onSave: (patch: Partial<NormalizedTrack>) => Promise<void>;
};

export default function TrackRow({
  track,
  index,
  selected,
  disabled,
  onEditingChange,
  onToggleSelect,
  onSave,
}: Props) {
  const [editing, setEditing] = useState<EditableField | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef<EditableField | null>(null);
  const errorId = useId();
  const { t } = useTranslation(["playlist", "common"]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  function beginEdit(field: EditableField, value: string) {
    if (disabled || editing) return;
    setDraft(value);
    setEditing(field);
    onEditingChange(true);
  }

  function finishEdit(focusButton: boolean) {
    restoreFocus.current = focusButton ? editing : null;
    setEditing(null);
    setSaveError(null);
    onEditingChange(false);
  }

  async function commit(original: string, focusButton: boolean) {
    if (!editing || saving || disabled) return;
    if (draft === original) {
      finishEdit(focusButton);
      return;
    }
    setSaving(true);
    try {
      const patch: Partial<NormalizedTrack> = {};
      if (editing === "artists") {
        patch.artists = draft.split(",").map((s) => s.trim()).filter(Boolean);
      } else {
        patch[editing] = draft;
      }
      await onSave(patch);
      finishEdit(focusButton);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function renderCell(field: EditableField, display: string) {
    const label = t("editField", { field: t(headers[field]), name: track.originalName });
    if (editing === field) {
      return (
        <div className="min-w-40 space-y-1">
          <input
            ref={inputRef}
            className="min-h-8 w-full rounded border border-indigo-400 bg-slate-900 px-2 py-1 text-base text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 sm:text-sm"
            value={draft}
            aria-label={label}
            aria-invalid={Boolean(saveError)}
            aria-describedby={saveError ? errorId : undefined}
            aria-busy={saving}
            readOnly={saving}
            disabled={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              // Retry and Cancel must not trigger another save on focus transfer.
              if (!saveError) void commit(display, false);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || saving) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void commit(display, true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                finishEdit(true);
              }
            }}
          />
          {saveError && (
            <>
              <p id={errorId} role="alert" className="wrap-anywhere text-red-200">
                {t("saveFailed")} {saveError}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={saving || disabled}
                  onClick={() => void commit(display, true)}
                  className="rounded-md bg-indigo-700 px-2 py-1.5 text-white hover:bg-indigo-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
                >
                  {t("common:actions.retry")}
                </button>
                <button
                  type="button"
                  disabled={saving || disabled}
                  onClick={() => finishEdit(true)}
                  className="rounded-md border border-slate-600 px-2 py-1.5 text-slate-100 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
                >
                  {t("common:actions.cancel")}
                </button>
              </div>
            </>
          )}
        </div>
      );
    }
    return (
      <button
        type="button"
        ref={(button) => {
          if (button && restoreFocus.current === field) {
            restoreFocus.current = null;
            button.focus();
          }
        }}
        disabled={disabled || editing !== null}
        className="block min-h-8 w-full rounded px-1 py-0.5 text-left underline-offset-4 enabled:cursor-text enabled:hover:bg-slate-700/60 enabled:hover:underline enabled:hover:decoration-dotted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        onClick={() => beginEdit(field, display)}
        aria-label={label}
        aria-description={field !== "originalName" && display ? display : undefined}
        title={label}
      >
        {display || <span className="text-slate-400">—</span>}
      </button>
    );
  }

  return (
    <tr className="border-t border-slate-700 hover:bg-slate-800/60">
      <td className="px-3 py-2">
        <input
          type="checkbox"
          className="h-4 w-4 accent-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          checked={selected}
          disabled={disabled}
          aria-label={t("selectTrack", { index: index + 1, name: track.originalName })}
          onChange={onToggleSelect}
        />
      </td>
      <td className="px-3 py-2 text-sm text-slate-400 tabular-nums">{index + 1}</td>
      <td className="px-3 py-1 text-sm text-slate-100">
        {renderCell("originalName", track.originalName)}
      </td>
      <td className="px-3 py-1 text-sm text-slate-200">
        {renderCell("artists", track.artists.join(", "))}
      </td>
      <td className="px-3 py-1 text-sm text-slate-300">
        {renderCell("albumName", track.albumName ?? "")}
      </td>
      <td className="px-3 py-1 text-sm text-slate-300">
        {renderCell("albumArtist", track.albumArtist ?? "")}
      </td>
    </tr>
  );
}
