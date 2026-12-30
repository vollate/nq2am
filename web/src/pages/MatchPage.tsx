import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router";
import { api, ApiError } from "../api";
import { downloadJson, sanitizeFilename } from "../lib/download";
import CreateApplePlaylistDialog, { useDialogFocus } from "../components/CreateApplePlaylistDialog";
import ProviderBadge from "../components/ProviderBadge";
import ReviewCard from "../components/ReviewCard";
import AgentAttempt from "../components/AgentAttempt";
import MatchScopeAction from "../components/MatchScopeAction";
import type { ApplePlaylistCreationDraft } from "../../../src/applePlaylistCreation";
import {
  areReviewOptionsCollapsed,
  collapseReviewOptionsAfterChoice,
  toggleReviewOptions,
} from "../../../src/reviewCollapse";
import { shouldShowGoTopButton } from "../../../src/scrollUi";
import {
  getRetryIndices,
  retryScopeForTab,
} from "../../../src/matchFilters";
import { useTasks } from "../tasks";
import type {
  AppleMatchResult,
  AppleMatchStatus,
  MatchJob,
  MatchReviewTab,
  MatchRetryScope,
  MusicProvider,
  PortablePlaylistFile,
  PortableTrack,
} from "../types";

const STATUS_STYLE: Record<AppleMatchStatus, string> = {
  matched: "bg-green-600/20 text-green-300 ring-green-500/40",
  not_found: "bg-red-600/20 text-red-300 ring-red-500/40",
  score_rejected: "bg-fuchsia-600/20 text-fuchsia-200 ring-fuchsia-500/40",
  ambiguous: "bg-yellow-600/20 text-yellow-200 ring-yellow-500/40",
  request_failed: "bg-orange-600/20 text-orange-200 ring-orange-500/40",
  not_implemented: "bg-slate-600/30 text-slate-300 ring-slate-500/40",
};
const TABS: MatchReviewTab[] = ["all", "ambiguous", "score_rejected", "request_failed", "not_found", "matched"];
const EMPTY_MESSAGES = {
  ambiguous: "emptyAmbiguous",
  score_rejected: "emptyScoreRejected",
  request_failed: "emptyRequestFailed",
  not_found: "emptyNotFound",
} as const;
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400";
const SECONDARY = `min-h-8 rounded-md border border-slate-600 bg-slate-800 px-3 py-1 font-medium text-slate-100 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS}`;
const ALERT = "rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm wrap-anywhere text-red-200";

type AgentConfigState = "loading" | "configured" | "unconfigured" | "error";
type AgentSync = { action: "started" | "cancelRequested"; runId: string };

export default function MatchPage() {
  const { id = "" } = useParams<{ id: string }>();
  // A late save for another playlist must never patch this report by index.
  return <MatchTask key={id} id={id} />;
}

function MatchTask({ id }: { id: string }) {
  const { t } = useTranslation("match");
  const { tasks, setActiveKey, refresh: refreshTasks } = useTasks();
  const [job, setJob] = useState<MatchJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollNonce, setPollNonce] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createdId, setCreatedId] = useState<string>();
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [agentConfigState, setAgentConfigState] = useState<AgentConfigState>("loading");
  const [agentPending, setAgentPending] = useState(false);
  const [agentSync, setAgentSync] = useState<AgentSync | null>(null);
  const [retryScope, setRetryScope] = useState<MatchRetryScope>("not_found");
  const [agentScope, setAgentScope] = useState<MatchRetryScope>("selected");
  const [tab, setTab] = useState<MatchReviewTab>("all");
  const [selectingIndices, setSelectingIndices] = useState<Set<number>>(() => new Set());
  const [selectionErrors, setSelectionErrors] = useState<Record<number, string>>({});
  const [reselectIdx, setReselectIdx] = useState<number | null>(null);
  const [showGoTop, setShowGoTop] = useState(false);
  const [collapsedReviewOptions, setCollapsedReviewOptions] = useState<Set<number>>(() => new Set());
  const [expandedReviewOptions, setExpandedReviewOptions] = useState<Set<number>>(() => new Set());
  const [retrySelectedIndices, setRetrySelectedIndices] = useState<Set<number>>(() => new Set());
  const createPlaylistButtonRef = useRef<HTMLButtonElement>(null);
  const reselectButtonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const report = job?.report;
  const isMatching = job?.status === "matching";
  const isCreating = creating || job?.status === "creating";
  const run = job?.agentRun;
  const isAgentRunning = run?.status === "running";
  const taskBusy = isMatching || isCreating || isAgentRunning || retrying || agentPending || !!agentSync;
  const selecting = selectingIndices.size > 0;

  useEffect(() => {
    if (agentConfigState !== "loading") return;
    let active = true;
    api.getAgentSettings().then((settings) => {
      if (active) setAgentConfigState(settings.configured ? "configured" : "unconfigured");
    }).catch(() => {
      if (active) setAgentConfigState("error");
    });
    return () => { active = false; };
  }, [agentConfigState]);

  useEffect(() => {
    setActiveKey(id);
  }, [id, setActiveKey]);

  useEffect(() => {
    setRetrySelectedIndices((prev) => {
      if (!report) return prev.size === 0 ? prev : new Set();
      const next = new Set([...prev].filter((idx) => idx >= 0 && idx < report.results.length));
      return next.size === prev.size ? prev : next;
    });
  }, [report]);

  useEffect(() => {
    function updateGoTopVisibility() {
      setShowGoTop(shouldShowGoTopButton(window.scrollY));
    }
    updateGoTopVisibility();
    window.addEventListener("scroll", updateGoTopVisibility, { passive: true });
    return () => window.removeEventListener("scroll", updateGoTopVisibility);
  }, []);

  useEffect(() => {
    setRetryScope((scope) => retryScopeForTab(tab, scope));
    setAgentScope((scope) => retryScopeForTab(tab, scope));
  }, [tab]);

  // Only GETs are retried. Each explicit refresh supersedes the previous timer
  // and any outstanding read, without discarding the last good snapshot.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    async function poll() {
      try {
        const next = await api.getMatchJob(id);
        if (cancelled) return;
        failures = 0;
        setJob(next);
        setAgentSync(null);
        setPollError(null);
        setLoading(false);
        if (next.status === "matching" || next.status === "creating" || next.agentRun?.status === "running") {
          timer = setTimeout(poll, 1200);
        } else {
          void refreshTasks();
        }
      } catch (err) {
        if (cancelled) return;
        setPollError(err instanceof Error ? err.message : String(err));
        setLoading(false);
        if (failures < 3) {
          timer = setTimeout(poll, 2000 * 2 ** failures);
          failures += 1;
        }
      }
    }

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [id, refreshTasks, pollNonce]);

  const stats = useMemo(() => {
    const counts = {
      total: report?.results.length ?? 0,
      matched: 0, not_found: 0, score_rejected: 0, ambiguous: 0, request_failed: 0, not_implemented: 0,
    };
    for (const r of report?.results ?? []) counts[r.status] += 1;
    return counts;
  }, [report]);
  const unmatchedCount = stats.total - stats.matched;
  const scopeCounts = { ...stats, selected: retrySelectedIndices.size, all: stats.total };
  const filteredIndices = useMemo(() => {
    if (!report || tab === "all" || tab === "matched") return [];
    return getRetryIndices(report.results, tab);
  }, [report, tab]);

  async function handleAgent(cancel = false) {
    if (agentPending || agentSync?.action === "cancelRequested") return;
    const runId = agentSync?.runId ?? run?.runId;
    const indices = cancel ? [] : getRetryIndices(report?.results ?? [], agentScope, [...retrySelectedIndices]);
    if (!cancel && (!indices.length || agentConfigState !== "configured" || taskBusy || selecting)) return;
    setAgentPending(true);
    setActionError(null);
    try {
      if (cancel) {
        if (!runId) return;
        await api.cancelAgent(id, runId);
        setAgentSync({ action: "cancelRequested", runId });
      } else {
        const started = await api.startAgent(id, indices);
        setAgentSync({ action: "started", runId: started.runId });
      }
      // Keep command acceptance separate from the first fallible status read.
      setPollNonce((n) => n + 1);
      void refreshTasks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setAgentPending(false);
    }
  }

  async function handleCreatePlaylist(draft: ApplePlaylistCreationDraft) {
    if (!report) return;
    setCreating(true);
    try {
      const res = await api.createApplePlaylist(id, draft.name, draft.description);
      setCreatedId(res.playlistId);
      setJob((prev) => prev && { ...prev, status: "created", error: undefined });
      setCreateDialogOpen(false);
      void refreshTasks();
    } catch (err) {
      if (err instanceof ApiError && err.status === 500) {
        setJob((prev) => prev && { ...prev, status: "create_failed", error: err.message });
        void refreshTasks();
      }
      throw err;
    } finally {
      setCreating(false);
    }
  }

  function handleExportUnmatched() {
    if (!report) return;
    const unmatched = report.results.filter((r) => r.status !== "matched");
    if (unmatched.length === 0) return;
    const file: PortablePlaylistFile = {
      format: "nq2am-playlist",
      version: 1,
      name: report.playlistName,
      provider: report.provider,
      tracks: unmatched.map<PortableTrack>((r) => ({
        name: r.track.originalName,
        artists: r.track.artists,
        album: r.track.albumName,
        durationMs: r.track.durationMs,
      })),
    };
    downloadJson(`${sanitizeFilename(report.playlistName ?? "playlist")}-unmatched.json`, file);
  }

  function clearSelectionErrors(indices: number[]) {
    setSelectionErrors((prev) => {
      const next = { ...prev };
      for (const idx of indices) delete next[idx];
      return next;
    });
  }

  async function handleRetry() {
    const indices = getRetryIndices(report?.results ?? [], retryScope, [...retrySelectedIndices]);
    if (!indices.length || taskBusy || selecting) return;
    setActionError(null);
    setRetrying(true);
    try {
      await api.retryMatch(id, retryScope, retryScope === "selected" ? indices : []);
      const clearRetried = (prev: Set<number>) => {
        const next = new Set(prev);
        for (const idx of indices) next.delete(idx);
        return next;
      };
      setCollapsedReviewOptions(clearRetried);
      setExpandedReviewOptions(clearRetried);
      clearSelectionErrors(indices);
      setTab(retryScope === "selected" ? "all" : retryScope);
      setRetrySelectedIndices(new Set());
      setJob((prev) => prev && {
        ...prev,
        status: "matching",
        progress: { processed: 0, total: indices.length },
      });
      setPollNonce((n) => n + 1);
      void refreshTasks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  }

  function toggleRetrySelected(idx: number) {
    setRetrySelectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  async function chooseCandidate(idx: number, appleMusicId: string | null, collapse = false) {
    if (taskBusy || selectingIndices.has(idx)) return;
    setSelectingIndices((prev) => new Set(prev).add(idx));
    clearSelectionErrors([idx]);
    try {
      const updated = await api.selectTrack(id, idx, appleMusicId);
      setJob((prev) => {
        if (!prev?.report) return prev;
        const results = prev.report.results.slice();
        results[idx] = updated;
        return { ...prev, report: { ...prev.report, results } };
      });
      if (collapse) {
        setCollapsedReviewOptions((prev) => collapseReviewOptionsAfterChoice(prev, idx));
        setExpandedReviewOptions((prev) => {
          const next = new Set(prev);
          next.delete(idx);
          return next;
        });
      }
      void refreshTasks();
      setReselectIdx((open) => open === idx ? null : open);
    } catch (err) {
      setSelectionErrors((prev) => ({ ...prev, [idx]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setSelectingIndices((prev) => {
        const next = new Set(prev);
        next.delete(idx);
        return next;
      });
    }
  }

  const refreshNotice = pollError && (
    <div role="alert" className={`${ALERT} flex flex-wrap items-center justify-between gap-2 text-left`}>
      <span>{t("refreshFailed", { error: pollError })}</span>
      <button type="button" className={SECONDARY} onClick={() => setPollNonce((n) => n + 1)}>
        {t("refresh")}
      </button>
    </div>
  );

  if (loading) return <div role="status" className="text-slate-400">{t("loading")}</div>;
  if (!job && refreshNotice) return refreshNotice;

  if (job?.status === "match_failed" && !run) {
    return (
      <div className="space-y-4">
        {refreshNotice}
        <div role="alert" className={ALERT}>
          {t("matchFailed", { error: job.error ?? t("unknownError") })}
        </div>
        <Link to={`/playlist/${encodeURIComponent(id)}`} className={`text-indigo-300 hover:underline ${FOCUS}`}>
          {t("backToRetry")}
        </Link>
      </div>
    );
  }

  if (isMatching && !isAgentRunning) {
    const p = job.progress;
    return (
      <div className="mx-auto max-w-md space-y-4 rounded-lg bg-slate-800 p-5 text-center sm:mt-16">
        <h1 className="text-xl font-semibold text-white">{t("matching.title")}</h1>
        <p className="text-sm tabular-nums text-slate-300">
          {p ? t("matching.progress", { processed: p.processed, total: p.total }) : t("matching.starting")}
        </p>
        <ProgressBar label={t("matching.label")} processed={p?.processed ?? 0} total={p?.total ?? 0} />
        {refreshNotice}
        <p className="text-xs text-slate-400">{t("matching.background")}</p>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="text-slate-400">
        {refreshNotice}
        {t("noReport")} <Link to={`/playlist/${encodeURIComponent(id)}`} className={`text-indigo-300 hover:underline ${FOCUS}`}>
          {t("backToPlaylist")}
        </Link>
      </div>
    );
  }

  const playlistId = createdId ?? tasks.find((task) => task.key === id)?.applePlaylistId;
  const createLabel = isCreating ? t("creating") : job.status === "created" ? t("createAnother")
    : job.status === "create_failed" ? t("retryCreate") : t("createPlaylist");
  const cancelAgent = (
    <button type="button" disabled={agentPending || agentSync?.action === "cancelRequested"}
      onClick={() => void handleAgent(true)} className={`${SECONDARY} text-sm`}>
      {t("agent.cancel")}
    </button>
  );

  return (
    <div className="min-w-0 space-y-3 sm:space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="min-w-0 truncate text-xl font-semibold text-white sm:text-2xl" title={report.playlistName}>
            {report.playlistName ?? t("title")}
          </h1>
          <ProviderBadge provider={report.provider} className="shrink-0" />
        </div>
        {stats.matched > 0 && (
          <button
            ref={createPlaylistButtonRef}
            type="button"
            onClick={() => setCreateDialogOpen(true)}
            disabled={taskBusy || selecting}
            className={`shrink-0 rounded-md bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-600 disabled:opacity-50 ${FOCUS}`}
          >
            {createLabel}
          </button>
        )}
      </div>
      {refreshNotice}
      {job.status === "creating" && <p role="status" className="text-sm text-indigo-200">{t("creatingNotice")}</p>}
      {job.status === "created" && !createDialogOpen && (
        <div role="status" className="rounded-md border border-green-500/40 bg-green-500/10 px-3 py-2 text-sm wrap-anywhere text-green-200">
          {t("createdMessage")}
          {playlistId && <code className="ml-1 font-mono">{t("createdIdSuffix", { playlistId })}</code>}
        </div>
      )}
      {job.status === "create_failed" && !createDialogOpen && (
        <div role="alert" className={ALERT}>{t("createDialog.failure", { error: job.error ?? t("unknownError") })}</div>
      )}

      <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4 sm:gap-3 lg:grid-cols-7">
        <StatCard label={t("stats.total")} value={stats.total} tone="neutral" total />
        <StatCard label={t("stats.matched")} value={stats.matched} tone="success" />
        <StatCard label={t("stats.not_found")} value={stats.not_found} tone="danger" />
        <StatCard label={t("stats.score_rejected")} value={stats.score_rejected} tone="rejected" />
        <StatCard label={t("stats.ambiguous")} value={stats.ambiguous} tone="warning" />
        <StatCard label={t("stats.request_failed")} value={stats.request_failed} tone="failure" />
        <StatCard label={t("stats.pending")} value={stats.not_implemented} tone="neutral" />
      </div>

      <div className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-start lg:gap-x-4">
        <div className="flex flex-wrap items-center gap-2">
          <MatchScopeAction
            scope={retryScope}
            counts={scopeCounts}
            onScopeChange={setRetryScope}
            onAction={() => void handleRetry()}
            scopeLabel={t("retry.scopeLabel")}
            actionLabel={retrying ? t("retry.running") : t("retry.action")}
            title={t("retry.title")}
            disabled={taskBusy}
            actionDisabled={selecting}
          />
          {unmatchedCount > 0 && (
            <button
              type="button"
              onClick={handleExportUnmatched}
              disabled={taskBusy}
              className={`${SECONDARY} w-full text-sm tabular-nums sm:min-h-10 sm:w-auto`}
              title={t("exportUnmatchedTitle")}
            >
              {t("exportUnmatched", { count: unmatchedCount })}
            </button>
          )}
        </div>
        <div className="min-w-0 space-y-1.5 lg:flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <MatchScopeAction
              scope={agentScope}
              counts={scopeCounts}
              onScopeChange={setAgentScope}
              onAction={() => void handleAgent()}
              scopeLabel={t("agent.scopeLabel")}
              actionLabel={t("agent.start", { count: scopeCounts[agentScope] })}
              title={t("agent.billing")}
              disabled={taskBusy}
              actionDisabled={agentConfigState !== "configured" || selecting}
              tone="agent"
            />
            {agentConfigState === "loading" && <span role="status" className="text-xs text-slate-400">{t("agent.checking")}</span>}
            {agentConfigState === "unconfigured" && (
              <Link to="/settings" className={`inline-flex min-h-8 items-center text-sm text-violet-300 hover:underline ${FOCUS}`}>
                {t("agent.configure")}
              </Link>
            )}
            {agentConfigState === "error" && (
              <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-red-200">
                {t("agent.settingsFailed")}
                <button type="button" className={SECONDARY} onClick={() => setAgentConfigState("loading")}>{t("refresh")}</button>
              </div>
            )}
          </div>
          <p className="text-xs text-slate-300 sm:leading-5">{t("agent.billing")}</p>
        </div>
      </div>
      {actionError && <div role="alert" className={ALERT}>{actionError}</div>}
      {agentSync && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-violet-200">
          <span role="status">{t(`agent.${agentSync.action}`)}</span>
          {agentSync.action === "started" && cancelAgent}
        </div>
      )}
      {run && (!agentSync || agentSync.runId === run.runId) && (
        <section className="space-y-2 rounded-md border border-violet-500/30 bg-violet-500/10 p-3 text-sm tabular-nums wrap-anywhere">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span role="status" className="font-medium text-violet-200">{t(`agent.states.${run.status}`)} · {run.processed}/{run.total}</span>
            {run.currentIndex !== undefined && <span>{report.results[run.currentIndex]?.track.originalName}</span>}
            {isAgentRunning && cancelAgent}
          </div>
          <ProgressBar agent label={t("agent.progress")} processed={run.processed} total={run.total} />
          <p>
            {t("agent.summary", { matched: run.matched, noMatch: run.noMatch, failed: run.failed })}
            {!!run.uncertain && <> · {t("agent.legacyUndecided", { count: run.uncertain })}</>}
          </p>
          {run.error && <p role="alert" className="text-red-200">{run.error}</p>}
          <AgentLogs key={run.runId} path={run.logDir} />
        </section>
      )}

      <div className="sticky top-14 z-20 -mx-4 border-b border-slate-700 bg-slate-900/95 px-4 backdrop-blur">
        <div
          role="tablist"
          aria-label={t("tabs.label")}
          className="flex items-center gap-1 overflow-x-auto"
          onKeyDown={(event) => {
            const index = TABS.indexOf(tab);
            let next: number;
            switch (event.key) {
              case "ArrowLeft": next = (index + TABS.length - 1) % TABS.length; break;
              case "ArrowRight": next = (index + 1) % TABS.length; break;
              case "Home": next = 0; break;
              case "End": next = TABS.length - 1; break;
              default: return;
            }
            event.preventDefault();
            setTab(TABS[next]);
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}
        >
          {TABS.map((key) => (
            <TabButton key={key} id={`${panelId}-${key}`} panelId={panelId} active={tab === key} onClick={() => setTab(key)}>
              {t(`tabs.${key}`, { count: scopeCounts[key] })}
            </TabButton>
          ))}
        </div>
      </div>

      <div role="tabpanel" id={panelId} aria-labelledby={`${panelId}-${tab}`} tabIndex={0} className={`min-w-0 ${FOCUS}`}>
        <fieldset disabled={taskBusy} className="min-w-0 w-full">
          {tab !== "all" && tab !== "matched" ? (
            filteredIndices.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-700 bg-slate-800/50 px-6 py-10 text-center text-slate-400">
                {t(EMPTY_MESSAGES[tab])}
              </div>
            ) : (
              <div className="space-y-3">
                {filteredIndices.map((i) => {
                  const result = report.results[i];
                  const props = {
                    result,
                    provider: report.provider,
                    retrySelected: retrySelectedIndices.has(i),
                    onToggleRetrySelected: () => toggleRetrySelected(i),
                  };
                  if (tab === "request_failed" || (tab === "not_found" && !result.candidates?.length)) {
                    return <IssueCard key={i} {...props} />;
                  }
                  return (
                    <ReviewCard
                      key={i}
                      {...props}
                      busy={selectingIndices.has(i)}
                      error={selectionErrors[i]}
                      collapsed={areReviewOptionsCollapsed(result, i, collapsedReviewOptions, expandedReviewOptions)}
                      onToggleCollapsed={() => {
                        setCollapsedReviewOptions((prev) => toggleReviewOptions(prev, i));
                        setExpandedReviewOptions((prev) => toggleReviewOptions(prev, i));
                      }}
                      onChoose={(appleMusicId) => void chooseCandidate(i, appleMusicId, true)}
                    />
                  );
                })}
              </div>
            )
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-700 bg-slate-800">
              <table className="w-full text-left">
                <thead className="bg-slate-800 text-xs uppercase tracking-wide text-slate-400">
                  <tr>
                    <th className="w-16 min-w-16 whitespace-nowrap px-3 py-2">{t("table.retry")}</th>
                    <th className="w-12 whitespace-nowrap px-3 py-2">{t("table.index")}</th>
                    <th className="px-3 py-2">{t("table.name")}</th>
                    <th className="px-3 py-2">{t("table.artists")}</th>
                    <th className="min-w-28 whitespace-nowrap px-3 py-2">{t("table.status")}</th>
                    <th className="px-3 py-2">{t("table.appleIdReason")}</th>
                    <th className="w-28 min-w-28 px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {report.results.map((r, i) => (tab === "all" || r.status === "matched") && (
                    <tr key={i} className="border-t border-slate-700 text-sm hover:bg-slate-700/30">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={retrySelectedIndices.has(i)}
                          onChange={() => toggleRetrySelected(i)}
                          className={`size-4 accent-indigo-500 ${FOCUS}`}
                          aria-label={t("retry.selectTrack", { name: r.track.originalName })}
                        />
                      </td>
                      <td className="px-3 py-2 tabular-nums text-slate-400">{i + 1}</td>
                      <td className="min-w-32 px-3 py-2 wrap-anywhere text-slate-100">{r.track.originalName}</td>
                      <td className="min-w-24 px-3 py-2 wrap-anywhere text-slate-300">{r.track.artists.join(", ")}</td>
                      <td className="min-w-28 whitespace-nowrap px-3 py-2">
                        <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${STATUS_STYLE[r.status]}`}>
                          {t(`status.${r.status}`)}
                        </span>
                        {r.selectionSource === "manual" && <span className="ml-1 text-xs text-slate-300">{t("manual")}</span>}
                      </td>
                      <td className="min-w-40 px-3 py-2 wrap-anywhere text-slate-400">
                        {r.appleMusicId ? <code className="font-mono">{r.appleMusicId}</code> : r.reason ?? "—"}
                        <AgentAttempt result={r} />
                        {selectionErrors[i] && reselectIdx !== i && (
                          <p role="alert" className="text-xs text-red-200">{t("selectionFailed", { error: selectionErrors[i] })}</p>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {!!r.candidates?.length && (
                          <button
                            type="button"
                            onClick={(event) => {
                              reselectButtonRef.current = event.currentTarget;
                              setReselectIdx(i);
                            }}
                            aria-haspopup="dialog"
                            aria-label={t("reselectTrack", { name: r.track.originalName })}
                            className={`${SECONDARY} min-h-8 px-2.5 text-xs`}
                          >
                            {t("reselect")}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </fieldset>
      </div>

      {reselectIdx !== null && report.results[reselectIdx] && (
        <ReselectDialog returnFocusRef={reselectButtonRef} onClose={() => setReselectIdx(null)}>
          <ReviewCard
            result={report.results[reselectIdx]}
            provider={report.provider}
            busy={taskBusy || selectingIndices.has(reselectIdx)}
            error={selectionErrors[reselectIdx]}
            onChoose={(appleMusicId) => void chooseCandidate(reselectIdx, appleMusicId)}
          />
        </ReselectDialog>
      )}
      {createDialogOpen && (
        <CreateApplePlaylistDialog
          source={{ name: job.sourcePlaylist?.name ?? report.playlistName, description: job.sourcePlaylist?.description }}
          returnFocusRef={createPlaylistButtonRef}
          onCancel={() => setCreateDialogOpen(false)}
          onConfirm={handleCreatePlaylist}
        />
      )}
      {showGoTop && (
        <button
          type="button"
          onClick={() => window.scrollTo({
            top: 0,
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          })}
          className={`fixed right-6 bottom-6 z-20 flex size-11 items-center justify-center rounded-full border border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700 ${FOCUS}`}
          aria-label={t("goTop")}
          title={t("goTop")}
        >
          <svg viewBox="0 0 24 24" className="size-5" aria-hidden="true">
            <path d="M12 20V4m-7 7 7-7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
    </div>
  );
}

function ReselectDialog({ returnFocusRef, onClose, children }: {
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation("match");
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useDialogFocus(closeRef, returnFocusRef, onClose);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/90 p-4 backdrop-blur-sm"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-slate-600 bg-slate-900"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2">
          <h2 id={titleId} className="text-lg font-semibold text-white">{t("reselectTitle")}</h2>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className={`size-9 shrink-0 rounded-md text-xl text-slate-300 hover:bg-slate-700 hover:text-white ${FOCUS}`}
            aria-label={t("createDialog.close")}
            title={t("createDialog.close")}
          >
            ×
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

function ProgressBar({ label, processed, total, agent = false }: {
  label: string;
  processed: number;
  total: number;
  agent?: boolean;
}) {
  const value = Math.min(Math.max(0, processed), Math.max(0, total));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={total || 1}
      aria-valuenow={total ? value : undefined}
      className="h-2 w-full overflow-hidden rounded-full bg-slate-900 tabular-nums"
    >
      <div
        className={`h-full transition-[width] motion-reduce:transition-none ${agent ? "bg-violet-400" : "bg-indigo-400"}`}
        style={{ width: `${total ? value / total * 100 : 0}%` }}
      />
    </div>
  );
}

function AgentLogs({ path }: { path: string }) {
  const { t } = useTranslation("match");
  const [feedback, setFeedback] = useState<"copied" | "failed" | null>(null);
  async function copyPath() {
    setFeedback(null);
    try {
      if (!navigator.clipboard?.writeText) {
        setFeedback("failed");
        return;
      }
      await navigator.clipboard.writeText(path);
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
      <span>{t("agent.logs")}</span>
      <code className="font-mono break-all select-all">{path}</code>
      <button type="button" className={`${SECONDARY} min-h-8`} onClick={() => void copyPath()}>{t("agent.copy")}</button>
      {feedback === "copied" && <span role="status" className="text-green-200">{t("agent.copied")}</span>}
      {feedback === "failed" && <span role="alert" className="text-red-200">{t("agent.copyFailed")}</span>}
    </div>
  );
}

function IssueCard({ result: r, provider, retrySelected, onToggleRetrySelected }: {
  result: AppleMatchResult;
  provider: MusicProvider;
  retrySelected: boolean;
  onToggleRetrySelected: () => void;
}) {
  const { t } = useTranslation("match");
  const failed = r.status === "request_failed";
  return (
    <div className={`flex items-start gap-2 rounded-lg border bg-slate-800/50 p-3 sm:gap-3 sm:p-4 ${failed ? "border-orange-500/30" : "border-slate-700"}`}>
      <input
        type="checkbox"
        checked={retrySelected}
        onChange={onToggleRetrySelected}
        className={`mt-4 size-4 shrink-0 accent-indigo-500 sm:mt-6 ${FOCUS}`}
        aria-label={t("retry.selectTrack", { name: r.track.originalName })}
      />
      {r.track.albumCoverUrl ? (
        <img src={r.track.albumCoverUrl} alt="" className="size-12 shrink-0 rounded object-cover sm:size-16" />
      ) : (
        <div className="size-12 shrink-0 rounded bg-slate-700 sm:size-16" />
      )}
      <div className="min-w-0 flex-1 wrap-anywhere">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">{t("original.heading")}</span>
          <ProviderBadge provider={provider} />
          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset sm:ml-auto ${STATUS_STYLE[r.status]}`}>
            {t(`status.${r.status}`)}
          </span>
        </div>
        <div className="mt-1 text-base font-semibold text-white">{r.track.originalName}</div>
        <div className="text-sm text-slate-300">{r.track.artists.join(", ")}</div>
        {r.track.albumName && <div className="text-xs text-slate-400">{r.track.albumName}</div>}
        <div className={`mt-2 text-xs ${failed ? "text-orange-200" : "text-slate-400"}`}>
          {r.reason ?? t(failed ? "requestFailedNoReason" : "notFoundNoReason")}
        </div>
        <AgentAttempt result={r} />
      </div>
    </div>
  );
}

function TabButton({ id, panelId, active, onClick, children }: {
  id: string;
  panelId: string;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      id={id}
      role="tab"
      aria-selected={active}
      aria-controls={panelId}
      tabIndex={active ? 0 : -1}
      onClick={onClick}
      className={`shrink-0 border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap tabular-nums transition-colors focus-visible:ring-inset motion-reduce:transition-none sm:px-4 ${FOCUS} ${
        active ? "border-indigo-400 text-white" : "border-transparent text-slate-400 hover:text-slate-200"
      }`}
    >
      {children}
    </button>
  );
}

function StatCard({ label, value, tone, total = false }: {
  label: string;
  value: number;
  tone: "success" | "danger" | "rejected" | "warning" | "failure" | "neutral";
  total?: boolean;
}) {
  const toneClasses: Record<typeof tone, string> = {
    success: "text-green-300",
    danger: "text-red-300",
    rejected: "text-fuchsia-200",
    warning: "text-yellow-200",
    failure: "text-orange-200",
    neutral: "text-slate-100",
  };
  return (
    <div className={`flex rounded-lg border border-slate-700 bg-slate-800 p-2 sm:p-3 ${total ? "col-span-3 items-center gap-2 sm:col-span-1 sm:flex-col sm:items-start sm:gap-0" : "flex-col"}`}>
      <div className="text-xs wrap-anywhere text-slate-400 sm:tracking-wide sm:uppercase">{label}</div>
      <div className={`mt-auto text-lg leading-5 font-semibold tabular-nums sm:pt-1 sm:text-2xl ${toneClasses[tone]}`}>{value}</div>
    </div>
  );
}
