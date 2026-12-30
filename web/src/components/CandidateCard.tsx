import { useTranslation } from "react-i18next";
import { fmtDelta, fmtDuration } from "../lib/duration";
import type { AppleCandidate } from "../types";

type Props = {
  candidate: AppleCandidate;
  sourceDurationMs?: number;
  selected: boolean;
  onChoose: () => void;
  busy?: boolean;
};

export default function CandidateCard({
  candidate,
  sourceDurationMs,
  selected,
  onChoose,
  busy,
}: Props) {
  const { t } = useTranslation("match");
  const delta = fmtDelta(candidate.durationMs, sourceDurationMs);
  const exact = delta === "exact";
  const versionLabel = (candidate.evidence?.parsedCandidate.versionDescriptors ?? [])
    .filter((descriptor) => descriptor.identityRelevant !== false)
    .map((descriptor) => descriptor.raw)
    .filter(Boolean)
    .join(" · ");
  const label = [candidate.name, candidate.artistName, candidate.albumName, versionLabel, candidate.storefront?.toUpperCase()]
    .filter(Boolean).join(" · ");
  const action = selected ? t("candidate.selected") : t("candidate.choose");

  return (
    <div
      className={`flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-center sm:gap-3 ${
        selected
          ? "border-indigo-500 bg-indigo-500/10"
          : "border-slate-700 bg-slate-800"
      }`}
    >
      <div className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 wrap-anywhere">
        {candidate.artworkUrl ? (
          <img
            src={candidate.artworkUrl}
            alt=""
            className="size-12 rounded object-cover sm:row-span-2 sm:size-14"
          />
        ) : (
          <div className="size-12 rounded bg-slate-700 sm:row-span-2 sm:size-14" />
        )}
        <div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium text-slate-100">{candidate.name}</span>
            {candidate.contentRating === "explicit" && (
              <span title={t("candidate.explicit")} className="rounded bg-slate-600 px-1 text-xs font-semibold text-slate-100">
                <span aria-hidden="true">E</span>
                <span className="sr-only">{t("candidate.explicit")}</span>
              </span>
            )}
            {candidate.storefront && (
              <span className="rounded bg-slate-700 px-1 text-xs font-semibold uppercase text-slate-300">
                {candidate.storefront}
              </span>
            )}
          </div>
          <div className="text-xs text-slate-400">
            {candidate.artistName}
            {candidate.albumName ? ` · ${candidate.albumName}` : ""}
          </div>
        </div>
        <div className="col-span-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums text-slate-400 sm:col-span-1">
          <span>{fmtDuration(candidate.durationMs)}</span>
          {delta && (
            <span className={exact ? "text-green-400" : "text-amber-400"}>
              ({exact ? t("candidate.exact") : delta})
            </span>
          )}
          <span>{t("candidate.score", { score: candidate.score.toFixed(2) })}</span>
          {versionLabel && <span>{t("candidate.version", { version: versionLabel })}</span>}
          {candidate.url && (
            <a
              href={candidate.url}
              target="_blank"
              rel="noreferrer"
              aria-label={t("candidate.openLabel", { name: label })}
              className="inline-flex min-h-8 items-center rounded text-indigo-300 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              {t("candidate.open")}
            </a>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={onChoose}
        disabled={busy || selected}
        aria-label={`${action}: ${label}`}
        className={`min-h-9 shrink-0 rounded-md px-3 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
          selected
            ? "bg-indigo-600 text-white"
            : "bg-slate-700 text-slate-100 hover:bg-slate-600 disabled:opacity-60"
        }`}
      >
        {action}
      </button>
    </div>
  );
}
