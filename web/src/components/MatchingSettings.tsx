import type { TFunction } from "i18next";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api";
import type { ArtistAliasCatalogStatus, MatchPreferences } from "../types";

const focusClass = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400";
const inputClass = `min-w-0 w-full rounded-md border border-slate-500 bg-slate-900 px-3 py-2 text-slate-100 placeholder:text-slate-400 ${focusClass}`;
const secondaryClass = `rounded-md border border-slate-500 bg-slate-900 px-4 py-2 text-sm font-medium text-slate-100 hover:border-indigo-400 disabled:opacity-50 ${focusClass}`;
const panelClass = "space-y-4 rounded-lg border border-slate-700 bg-slate-800 p-4 text-sm";

const performanceFields = [
  { key: "matchConcurrency", name: "concurrency", min: 1, max: 10 },
  { key: "appleRequestIntervalMs", name: "interval", min: 0, max: 10_000 },
  { key: "appleRequestTimeoutMs", name: "requestTimeout", min: 1_000, max: 120_000 },
  { key: "appleMaxAttempts", name: "maxAttempts", min: 1, max: 10 },
  { key: "appleRetryBaseDelayMs", name: "retryDelay", min: 0, max: 60_000 },
  { key: "artworkTimeoutMs", name: "artworkTimeout", min: 1_000, max: 120_000 },
] as const;
const pauseFields = [
  { key: "appleRandomPauseMinMs", name: "min", min: 0, max: 60_000 },
  { key: "appleRandomPauseMaxMs", name: "max", min: 0, max: 60_000 },
] as const;
type NumericField = (typeof performanceFields)[number] | (typeof pauseFields)[number];
type NumericValues = Partial<Record<NumericField["key"], string>>;

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

function useSettingsResource<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    load().then((next) => {
      if (active) setData(next);
    }).catch((err) => {
      if (active) setLoadError(errorMessage(err));
    });
    return () => { active = false; };
  }, [load, attempt]);

  function retry() {
    setLoadError(null);
    setAttempt((n) => n + 1);
  }
  return { data, setData, loadError, retry };
}

function LoadError({ message, retry }: { message: string; retry: () => void }) {
  const { t } = useTranslation("settings");
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-red-200">
      <p className="wrap-anywhere">{message}</p>
      <button type="button" onClick={retry} className={secondaryClass}>{t("buttons.retry")}</button>
    </div>
  );
}

export default function MatchingSettings() {
  const { t } = useTranslation("settings");
  const { data: savedPrefs, setData: setSavedPrefs, loadError, retry } = useSettingsResource(api.getPreferences);
  const [changes, setChanges] = useState<Partial<MatchPreferences>>({});
  const [drafts, setDrafts] = useState<NumericValues>({});
  const [performanceOpen, setPerformanceOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (loadError !== null) {
    return (
      <section className={panelClass}>
        <LoadError message={t("matching.loadFailed", { error: loadError })} retry={retry} />
      </section>
    );
  }
  if (!savedPrefs) {
    return <p role="status" className={`${panelClass} text-slate-400`}>{t("matching.loading")}</p>;
  }

  const prefs = { ...savedPrefs, ...changes };
  const errors: NumericValues = {};
  // Hidden pause drafts stay editable if re-enabled, but never replace the saved range while off.
  const fields = prefs.appleRandomPauseEnabled ? [...performanceFields, ...pauseFields] : performanceFields;
  for (const { key, min, max } of fields) {
    const raw = drafts[key] ?? String(savedPrefs[key]);
    const value = Number(raw);
    if (!raw.trim() || !Number.isInteger(value) || value < min || value > max) {
      errors[key] = t("matching.performance.integerError", { min, max });
    } else {
      prefs[key] = value;
    }
  }
  const rangeError = prefs.appleRandomPauseEnabled && !errors.appleRandomPauseMinMs &&
    !errors.appleRandomPauseMaxMs && prefs.appleRandomPauseMinMs > prefs.appleRandomPauseMaxMs;
  const firstInvalid = fields.find(({ key }) => errors[key] || (rangeError && key === "appleRandomPauseMinMs"));
  const performanceDirty = prefs.appleRandomPauseEnabled !== savedPrefs.appleRandomPauseEnabled ||
    fields.some(({ key }) => errors[key] || prefs[key] !== savedPrefs[key]);
  const dirty = performanceDirty || (Object.keys(changes) as (keyof MatchPreferences)[])
    .some((key) => prefs[key] !== savedPrefs[key]);

  function clearFeedback() {
    setSaved(false);
    setError(null);
  }

  function patch(update: Partial<MatchPreferences>) {
    setChanges((prev) => ({ ...prev, ...update }));
    clearFeedback();
  }

  async function save() {
    if (saving) return;
    clearFeedback();
    if (firstInvalid) {
      setPerformanceOpen(true);
      requestAnimationFrame(() => document.getElementById(firstInvalid.key)?.focus());
      return;
    }
    setSaving(true);
    try {
      const next = await api.putPreferences(prefs);
      setSavedPrefs(next);
      setChanges({});
      setDrafts({});
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  function numberField(field: NumericField) {
    const { key, name } = field;
    const pause = name === "min" || name === "max";
    return (
      <NumberPreference
        key={key}
        field={field}
        label={pause ? t(`matching.performance.randomPause.${name}Label`) : t(`matching.performance.${name}.label`)}
        tooltip={pause ? t(`matching.performance.randomPause.${name}Tooltip`) : t(`matching.performance.${name}.tooltip`)}
        help={pause ? undefined : t(`matching.performance.${name}.help`)}
        value={drafts[key] ?? String(prefs[key])}
        error={errors[key]}
        rangeError={pause && rangeError}
        onChange={(value) => {
          setDrafts((prev) => ({ ...prev, [key]: value }));
          clearFeedback();
        }}
      />
    );
  }

  return (
    <section className={`${panelClass} text-slate-300`}>
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-white">{t("matching.title")}</h2>
          <span className="rounded bg-slate-700 px-2 py-0.5 text-xs text-slate-300">
            {t("matching.scoringVersion", { version: prefs.scoringVersion })}
          </span>
        </div>
        <p className="mt-1 text-slate-400">{t("matching.description")}</p>
      </div>

      <fieldset disabled={saving} aria-busy={saving} className="min-w-0 space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <FieldTitle id="explicitPreference" label={t("matching.explicit.label")} tooltip={t("matching.explicit.tooltip")} />
            <select
              id="explicitPreference"
              value={prefs.explicitPreference}
              onChange={(e) => patch({ explicitPreference: e.target.value as MatchPreferences["explicitPreference"] })}
              className={inputClass}
            >
              <option value="none">{t("matching.explicit.options.none")}</option>
              <option value="explicit">{t("matching.explicit.options.explicit")}</option>
              <option value="clean">{t("matching.explicit.options.clean")}</option>
            </select>
            <span className="text-xs text-slate-400">{t("matching.explicit.help")}</span>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <FieldTitle id="storefront" label={t("matching.storefront.label")} tooltip={t("matching.storefront.tooltip")} />
            <input
              id="storefront"
              type="text"
              value={prefs.storefront}
              onChange={(e) => patch({ storefront: e.target.value })}
              placeholder={t("matching.storefront.placeholder")}
              className={inputClass}
            />
            <span className="text-xs text-slate-400">{t("matching.storefront.help")}</span>
          </div>
        </div>

        <div className="space-y-1">
          {([
            ["preferDurationMatch", "preferDuration"],
            ["preferOriginalVersion", "preferOriginal"],
            ["nativeSearch", "nativeSearch"],
          ] as const).map(([key, name]) => (
            <FieldTitle key={key} id={key} label={t(`matching.${name}`)} tooltip={t(`matching.${name}Tooltip`)}>
              <input
                id={key}
                type="checkbox"
                className={`size-4 shrink-0 accent-indigo-500 ${focusClass}`}
                checked={prefs[key]}
                onChange={(e) => patch({ [key]: e.target.checked })}
              />
            </FieldTitle>
          ))}
          <p className="ml-6 text-xs text-slate-400">{t("matching.nativeSearchHelp")}</p>
        </div>

        {prefs.nativeSearch && (
          <div className="flex max-w-sm flex-col gap-1">
            <FieldTitle id="cjkDetection" label={t("matching.cjk.label")} tooltip={t("matching.cjk.tooltip")} />
            <select
              id="cjkDetection"
              value={prefs.cjkDetection}
              onChange={(e) => patch({ cjkDetection: e.target.value as MatchPreferences["cjkDetection"] })}
              className={inputClass}
            >
              <option value="source">{t("matching.cjk.options.source")}</option>
              <option value="text">{t("matching.cjk.options.text")}</option>
            </select>
            <span className="text-xs text-slate-400">{t("matching.cjk.help")}</span>
          </div>
        )}

        <details
          open={performanceOpen}
          onToggle={(e) => setPerformanceOpen(e.currentTarget.open)}
          className="space-y-4 border-t border-slate-700 pt-3"
        >
          <summary className={`cursor-pointer rounded-md py-2 font-semibold text-slate-100 hover:text-indigo-200 ${focusClass}`}>
            {t("matching.performance.title")}
            {performanceDirty && <span className="ml-2 inline-block text-xs font-normal text-amber-200">{t("unsaved")}</span>}
          </summary>
          <p className="text-xs leading-relaxed text-slate-400">{t("matching.performance.description")}</p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {performanceFields.map(numberField)}
          </div>
          <div className="space-y-3 border-t border-slate-700 pt-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <FieldTitle
                  id="appleRandomPauseEnabled"
                  label={t("matching.performance.randomPause.label")}
                  tooltip={t("matching.performance.randomPause.tooltip")}
                />
                <p className="mt-1 text-xs leading-relaxed text-slate-400">{t("matching.performance.randomPause.help")}</p>
              </div>
              <Toggle checked={prefs.appleRandomPauseEnabled} onChange={(checked) => patch({ appleRandomPauseEnabled: checked })} />
            </div>
            {prefs.appleRandomPauseEnabled && (
              <div className="grid gap-4 sm:grid-cols-2">{pauseFields.map(numberField)}</div>
            )}
            {rangeError && (
              <p id="pause-range-error" role="alert" className="text-red-300">{t("matching.performance.randomPause.rangeError")}</p>
            )}
          </div>
        </details>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={saving}
          aria-busy={saving}
          className={`rounded-md bg-indigo-700 px-4 py-2 font-semibold text-white hover:bg-indigo-600 disabled:opacity-50 ${focusClass}`}
        >
          {t(saving ? "matching.saving" : "matching.save")}
        </button>
        {dirty && <span className="text-amber-200">{t("unsaved")}</span>}
        {error !== null && <p role="alert" className="wrap-anywhere text-red-300">{t("matching.saveFailed", { error })}</p>}
        {saved && <span role="status" className="text-green-300">{t("matching.saved")}</span>}
      </div>
      <AliasCatalogSettings />
    </section>
  );
}

function NumberPreference({ field, label, tooltip, help, value, error, rangeError, onChange }: {
  field: NumericField;
  label: string;
  tooltip: string;
  help?: string;
  value: string;
  error?: string;
  rangeError: boolean;
  onChange: (value: string) => void;
}) {
  const { key, min, max } = field;
  const ms = key.endsWith("Ms");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <FieldTitle id={key} label={label} tooltip={tooltip} />
      <div className="relative">
        <input
          id={key}
          type="number"
          inputMode="numeric"
          required
          value={value}
          min={min}
          max={max}
          step={1}
          aria-invalid={Boolean(error || rangeError)}
          aria-describedby={error ? `${key}-error` : rangeError ? "pause-range-error" : help ? `${key}-help` : undefined}
          onChange={(e) => onChange(e.target.value)}
          className={`${inputClass} scroll-mt-20 aria-invalid:border-red-400 ${ms ? "pr-12" : ""}`}
        />
        {ms && <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-slate-400">ms</span>}
      </div>
      {error && <p id={`${key}-error`} className="text-red-300">{error}</p>}
      {help && <span id={`${key}-help`} className="text-xs text-slate-400">{help}</span>}
    </div>
  );
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button
      id="appleRandomPauseEnabled"
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative h-7 w-12 shrink-0 rounded-full border transition-colors motion-reduce:transition-none ${focusClass} ${
        checked ? "border-indigo-400 bg-indigo-500" : "border-slate-500 bg-slate-700"
      }`}
    >
      <span className={`absolute left-0 top-0.5 size-5.5 rounded-full bg-white transition-transform motion-reduce:transition-none ${
        checked ? "translate-x-5.5" : "translate-x-0.5"
      }`} />
    </button>
  );
}

function FieldTitle({ id, label, tooltip, children }: {
  id?: string;
  label: string;
  tooltip: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  const helpId = useId();
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        {children}
        {id ? <label htmlFor={id}>{label}</label> : <h3 className="font-semibold text-slate-100">{label}</h3>}
        <button
          type="button"
          aria-label={t("matching.helpFor", { label })}
          aria-expanded={open}
          aria-controls={helpId}
          onClick={() => setOpen(!open)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
          }}
          className={`inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-full text-slate-300 hover:bg-slate-700 hover:text-indigo-200 aria-expanded:bg-slate-700 ${focusClass}`}
        >
          <span aria-hidden="true" className="inline-flex size-5 items-center justify-center rounded-full border border-slate-500 text-xs font-semibold">?</span>
        </button>
      </div>
      <p id={helpId} hidden={!open} className="mt-1 wrap-anywhere rounded-md bg-slate-900 px-3 py-2 text-sm leading-relaxed text-slate-200">
        {tooltip}
      </p>
    </div>
  );
}

function AliasCatalogSettings() {
  const { t } = useTranslation("settings");
  const { data: catalog, setData: setCatalog, loadError, retry } = useSettingsResource(api.getArtistAliasCatalog);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelledNote, setCancelledNote] = useState(false);
  const downloading = catalog?.status === "downloading";
  const hasCatalog = Boolean(catalog?.refreshedAt);

  useEffect(() => {
    if (!downloading || pending) return;
    let active = true;
    let timer = window.setTimeout(poll, 500);
    async function poll() {
      try {
        const next = await api.getArtistAliasCatalog();
        if (!active) return;
        setCatalog(next);
        setError(null);
        if (next.status !== "downloading") return;
      } catch (err) {
        if (!active) return;
        setError(errorMessage(err));
      }
      timer = window.setTimeout(poll, 500);
    }
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [downloading, pending, setCatalog]);

  async function download() {
    if (!catalog || downloading || pending) return;
    setPending(true);
    setError(null);
    setCancelledNote(false);
    setCatalog({ ...catalog, status: "downloading", error: undefined, progress: { phase: "listing", bytesReceived: 0 } });
    try {
      setCatalog(await api.downloadArtistAliasCatalog());
    } catch (err) {
      setCatalog(catalog);
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  async function cancelDownload() {
    if (!downloading || pending) return;
    setPending(true);
    setError(null);
    try {
      const next = await api.cancelArtistAliasCatalogDownload();
      setCatalog(next);
      setCancelledNote(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  const failed = !cancelledNote && (catalog?.status === "failed" || (!downloading && error !== null));
  return (
    <section className="space-y-3 border-t border-slate-700 pt-4">
      <div>
        <FieldTitle label={t("matching.aliasCatalog.title")} tooltip={t("matching.aliasCatalog.tooltip")} />
        <p className="mt-1 text-xs leading-relaxed text-slate-400">{t("matching.aliasCatalog.description")}</p>
      </div>
      {loadError !== null ? (
        <LoadError message={t("matching.aliasCatalog.loadFailed", { error: loadError })} retry={retry} />
      ) : !catalog ? (
        <p role="status" className="text-slate-400">{t("matching.aliasCatalog.loading")}</p>
      ) : (
        <>
          {hasCatalog && <CatalogSummary catalog={catalog} />}
          {!hasCatalog && !downloading && !failed && !cancelledNote && <p>{t("matching.aliasCatalog.idleNever")}</p>}
          {failed && (
            <p role="alert" className="wrap-anywhere text-red-300">
              {t(hasCatalog ? "matching.aliasCatalog.failed" : "matching.aliasCatalog.firstFailed")} {error ?? catalog.error}
            </p>
          )}
          {cancelledNote && !downloading && <p role="status" className="text-slate-400">{t("matching.aliasCatalog.cancelled")}</p>}
          {downloading && <CatalogProgress catalog={catalog} />}
          {downloading && error && <p role="alert" className="wrap-anywhere text-red-300">{error}</p>}
          <button
            type="button"
            onClick={downloading ? cancelDownload : download}
            disabled={pending}
            className={secondaryClass}
          >
            {downloading ? t("matching.aliasCatalog.cancel") : t(hasCatalog ? "matching.aliasCatalog.redownload" : "matching.aliasCatalog.download")}
          </button>
        </>
      )}
    </section>
  );
}

function useSourceNames() {
  const { t } = useTranslation("settings");
  return {
    musicbrainz: t("matching.aliasCatalog.sources.musicbrainz"),
    vocadb: t("matching.aliasCatalog.sources.vocadb"),
    utaitedb: t("matching.aliasCatalog.sources.utaitedb"),
    touhoudb: t("matching.aliasCatalog.sources.touhoudb"),
  };
}

function CatalogSummary({ catalog }: { catalog: ArtistAliasCatalogStatus }) {
  const { t, i18n } = useTranslation("settings");
  const sourceNames: Record<string, string> = useSourceNames();
  const ids = catalog.sources.length ? catalog.sources.map((source) => source.id) : Object.keys(sourceNames);
  const sources = ids.map((id) => {
    const name = sourceNames[id] ?? id;
    const count = catalog.sourceCounts?.[id];
    return typeof count === "number" ? `${name} ${count}` : name;
  }).join(" · ");
  return (
    <div className="space-y-1">
      {catalog.refreshedAt && <p>{t("matching.aliasCatalog.downloadedAt", { date: new Date(catalog.refreshedAt).toLocaleString(i18n.language) })}</p>}
      {catalog.dumpDate && <p>{t("matching.aliasCatalog.dumpDate", { date: formatDumpDate(catalog.dumpDate, i18n.language) })}</p>}
      <p>{t("matching.aliasCatalog.idleReady", { count: catalog.groupCount, sources })}</p>
    </div>
  );
}

function CatalogProgress({ catalog }: { catalog: ArtistAliasCatalogStatus }) {
  const { t } = useTranslation("settings");
  const sourceNames = useSourceNames();
  const progress = catalog.progress;
  const progressPercent = progress?.percent;
  let progressLabel = t("matching.aliasCatalog.downloading");
  if (progress?.phase === "listing") progressLabel = t("matching.aliasCatalog.listing");
  else if (progress?.phase === "compiling") progressLabel = t("matching.aliasCatalog.compiling");
  else if (progress?.currentSource && progress.currentSource in sourceNames) {
    progressLabel = t("matching.aliasCatalog.downloadingSource", {
      source: sourceNames[progress.currentSource as keyof typeof sourceNames],
    });
  }
  const progressSize =
    progress && (progress.bytesReceived > 0 || (progress.bytesTotal ?? 0) > 0)
      ? progress.bytesTotal
        ? t("matching.aliasCatalog.progressSize", {
            received: formatBytes(progress.bytesReceived),
            total: formatBytes(progress.bytesTotal),
          })
        : formatBytes(progress.bytesReceived)
      : "";
  const progressSpeed =
    progress?.phase === "downloading" && typeof progress.bytesPerSecond === "number" && progress.bytesPerSecond > 0
      ? t("matching.aliasCatalog.progressSpeed", { speed: formatBytes(progress.bytesPerSecond) })
      : "";
  const progressEta =
    progress?.phase === "downloading" && typeof progress.etaSeconds === "number"
      ? t("matching.aliasCatalog.progressEta", { eta: translateEta(t, progress.etaSeconds) })
      : "";
  const progressStats = [
    progressSize,
    typeof progressPercent === "number" ? t("matching.aliasCatalog.progressPercent", { percent: progressPercent }) : "",
    progressSpeed,
    progressEta,
  ].filter(Boolean).join(" · ");

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p>{progressLabel}</p>
        {progressStats && <p className="tabular-nums text-slate-400">{progressStats}</p>}
      </div>
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-slate-900"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progressPercent}
        aria-label={[progressLabel, progressStats].filter(Boolean).join(" ")}
      >
        {typeof progressPercent === "number" ? (
          <div
            className="h-full bg-indigo-400 transition-[width] motion-reduce:transition-none"
            style={{ width: `${Math.max(2, progressPercent)}%` }}
          />
        ) : (
          <div className="h-full w-1/3 bg-indigo-400 motion-safe:animate-pulse motion-reduce:animate-none motion-reduce:transition-none" />
        )}
      </div>
    </div>
  );
}

function formatBytes(bytes: number, referenceBytes = bytes): string {
  const abs = Math.max(bytes, 0);
  if (referenceBytes >= 1024 * 1024 * 1024) return `${(abs / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (referenceBytes >= 1024 * 1024) return `${(abs / (1024 * 1024)).toFixed(1)} MB`;
  if (referenceBytes >= 1024) return `${(abs / 1024).toFixed(1)} KB`;
  return `${Math.round(abs)} B`;
}

function translateEta(t: TFunction<"settings">, seconds: number): string {
  const { key, params } = etaParts(seconds);
  return t(key, params);
}

type EtaKey =
  | "matching.aliasCatalog.etaHours"
  | "matching.aliasCatalog.etaHoursMinutes"
  | "matching.aliasCatalog.etaMinutes"
  | "matching.aliasCatalog.etaSeconds";

function etaParts(seconds: number): { key: EtaKey; params: Record<string, number> } {
  const total = Math.max(1, Math.round(seconds));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (minutes === 0) return { key: "matching.aliasCatalog.etaHours", params: { hours } };
    return { key: "matching.aliasCatalog.etaHoursMinutes", params: { hours, minutes } };
  }
  if (total >= 60) {
    return { key: "matching.aliasCatalog.etaMinutes", params: { minutes: Math.round(total / 60) } };
  }
  return { key: "matching.aliasCatalog.etaSeconds", params: { seconds: total } };
}

function formatDumpDate(isoDate: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(isoDate);
  if (!match) return isoDate;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).toLocaleDateString(locale);
}
