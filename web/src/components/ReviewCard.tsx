import { useTranslation } from "react-i18next";
import { fmtDuration } from "../lib/duration";
import type { AppleMatchResult, AppleMatchStatus, MusicProvider } from "../types";
import CandidateCard from "./CandidateCard";
import AgentAttempt from "./AgentAttempt";
import ProviderBadge from "./ProviderBadge";

const STATUS_STYLE: Record<AppleMatchStatus, string> = {
  matched: "bg-green-600/20 text-green-300 ring-green-500/40",
  not_found: "bg-red-600/20 text-red-300 ring-red-500/40",
  score_rejected: "bg-fuchsia-600/20 text-fuchsia-200 ring-fuchsia-500/40",
  ambiguous: "bg-yellow-600/20 text-yellow-200 ring-yellow-500/40",
  request_failed: "bg-orange-600/20 text-orange-200 ring-orange-500/40",
  not_implemented: "bg-slate-600/30 text-slate-300 ring-slate-500/40",
};

type Props = {
  result: AppleMatchResult;
  provider: MusicProvider;
  busy: boolean;
  error?: string;
  collapsed?: boolean;
  retrySelected?: boolean;
  onToggleCollapsed?: () => void;
  onToggleRetrySelected?: () => void;
  onChoose: (appleMusicId: string | null) => void;
};

export default function ReviewCard({
  result: r,
  provider,
  busy,
  error,
  collapsed = false,
  retrySelected = false,
  onToggleCollapsed,
  onToggleRetrySelected,
  onChoose,
}: Props) {
  const { t } = useTranslation("match");
  const artistLine = r.track.artists.join(", ");
  const candidates = r.candidates ?? [];
  const bridged = candidates.some((c) => c.addableId && c.addableId !== c.id);
  const manualNoMatch = r.selectionSource === "manual" && (r.status === "not_found" || r.status === "score_rejected");
  // Storefront variants may share a native ID. Prefer a matching account ID
  // within that group and highlight only one row, even when both IDs repeat.
  const variants = candidates.filter((c) => c.id === r.selectedId);
  const accountId = r.appleMusicId ?? r.selectedId;
  const selectedCandidate = variants.find((c) => c.addableId === accountId)
    ?? variants[0]
    ?? (accountId ? candidates.find((c) => c.addableId === accountId || c.id === accountId) : undefined);
  const metadata = [
    [t("original.singer"), artistLine],
    [t("original.album"), r.track.albumName],
    [t("original.albumArtist"), r.track.albumArtist !== artistLine ? r.track.albumArtist : undefined],
    [t("original.duration"), fmtDuration(r.track.durationMs)],
  ];

  return (
    <div className="rounded-lg border border-slate-700 bg-slate-800/50 p-3 wrap-anywhere sm:p-4">
      <div className="mb-3 flex flex-col gap-3 sm:flex-row">
        <div className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2">
          <div className="flex items-center gap-2 sm:row-span-2 sm:gap-3">
            {onToggleRetrySelected && (
              <input
                type="checkbox"
                checked={retrySelected}
                onChange={onToggleRetrySelected}
                className="size-4 accent-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                aria-label={t("retry.selectTrack", { name: r.track.originalName })}
              />
            )}
            {r.track.albumCoverUrl ? (
              <img src={r.track.albumCoverUrl} alt="" className="size-12 rounded object-cover sm:size-20" />
            ) : (
              <div className="size-12 rounded bg-slate-700 sm:size-20" />
            )}
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                {t("original.heading")}
              </span>
              <ProviderBadge provider={provider} />
              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${STATUS_STYLE[r.status]}`}>
                {t(`status.${r.status}`)}
              </span>
              {r.selectionSource === "manual" && <span className="text-xs text-slate-300">{t("manual")}</span>}
            </div>
            <div className="mt-1 text-base font-semibold text-white">{r.track.originalName}</div>
          </div>
          <dl className="col-span-2 space-y-1 text-xs tabular-nums sm:col-span-1">
            {metadata.map(([label, value]) => value && (
              <div key={label} className="flex gap-2">
                <dt className="w-20 shrink-0 text-slate-400 sm:w-24">{label}</dt>
                <dd className="min-w-0 flex-1 text-slate-300">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
        <button
          type="button"
          onClick={() => onChoose(null)}
          disabled={busy}
          className={`min-h-9 w-full shrink-0 rounded-md px-3 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-60 sm:w-auto sm:self-start ${
            manualNoMatch
              ? "bg-red-600 text-white hover:bg-red-700"
              : "bg-red-600/20 text-red-300 ring-1 ring-inset ring-red-500/40 hover:bg-red-600/30"
          }`}
        >
          {manualNoMatch ? t("noMatchSelected") : t("noMatch")}
        </button>
      </div>
      <AgentAttempt result={r} />
      {r.reason && (
        <p className="mb-2 rounded-md bg-slate-900/40 px-3 py-2 text-xs text-slate-400">
          {r.reason}
        </p>
      )}
      {error && <p role="alert" className="mb-2 text-sm text-red-200">{t("selectionFailed", { error })}</p>}
      {collapsed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-700 bg-slate-900/40 px-3 py-2">
          <div className="min-w-0 text-sm text-slate-300">
            {selectedCandidate
              ? t("reviewOptions.selected", { name: [selectedCandidate.name, selectedCandidate.albumName].filter(Boolean).join(" · ") })
              : manualNoMatch && t("reviewOptions.noMatch")}
          </div>
          {onToggleCollapsed && (
            <button
              type="button"
              onClick={onToggleCollapsed}
              className="min-h-8 shrink-0 rounded-md border border-slate-600 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              {t("reviewOptions.show")}
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {bridged && <p className="text-xs text-slate-400">{t("nativeNotice")}</p>}
          {candidates.map((c, index) => (
            <CandidateCard
              key={`${c.id}-${c.storefront ?? index}`}
              candidate={c}
              sourceDurationMs={r.track.durationMs}
              selected={selectedCandidate === c}
              busy={busy}
              onChoose={() => onChoose(c.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
