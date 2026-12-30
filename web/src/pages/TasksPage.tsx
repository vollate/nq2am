import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { api } from "../api";
import ProviderBadge from "../components/ProviderBadge";
import TaskStatusBadge from "../components/TaskStatusBadge";
import { useTasks } from "../tasks";
import type { TaskSummary } from "../types";

type DestructiveAction = "delete" | "clear";
type Action = "retry" | DestructiveAction;

export default function TasksPage() {
  const { tasks, loading, error, refresh: refreshTasks, activeKey, setActiveKey } = useTasks();
  const { t } = useTranslation(["tasks", "common"]);
  const navigate = useNavigate();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pendingAction, setPendingAction] = useState<Action | null>(null);
  const [confirmation, setConfirmation] = useState<DestructiveAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const promptId = useId();
  const inFlight = useRef<Promise<void> | null>(null);
  const refresh = useCallback(() => {
    inFlight.current ??= refreshTasks().finally(() => {
      inFlight.current = null;
    });
    return inFlight.current;
  }, [refreshTasks]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const anyRunning = tasks.some((t) => t.status === "matching" || t.status === "creating");
  useEffect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => void refresh(), 1500);
    return () => clearInterval(id);
  }, [refresh, anyRunning]);

  // Drop selections that no longer exist after a refresh/delete.
  useEffect(() => {
    setSelected((prev) => {
      const live = new Set(tasks.map((t) => t.key));
      const next = new Set([...prev].filter((k) => live.has(k)));
      return next.size === prev.size ? prev : next;
    });
  }, [tasks]);

  const completedCount = useMemo(
    () => tasks.filter((t) => t.status === "created").length,
    [tasks],
  );
  const retryableSelected = useMemo(
    () => tasks.filter((t) => selected.has(t.key) && t.status === "match_failed"),
    [tasks, selected],
  );
  const allSelected = tasks.length > 0 && selected.size === tasks.length;
  const locked = pendingAction !== null || confirmation !== null;
  const confirmCount = confirmation === "clear" ? completedCount : selected.size;

  function toggleOne(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(tasks.map((t) => t.key)));
  }

  function open(task: TaskSummary) {
    setActiveKey(task.key);
    const dest = task.status === "fetched" ? "playlist" : "match";
    navigate(`/${dest}/${encodeURIComponent(task.key)}`);
  }

  function askToRemove(action: DestructiveAction, button: HTMLButtonElement) {
    trigger.current = button;
    setActionError(null);
    setConfirmation(action);
  }

  function cancelRemoval() {
    setConfirmation(null);
    requestAnimationFrame(() => trigger.current?.focus());
  }

  async function runAction(action: Action) {
    if (pendingAction) return;
    if (action === "retry") {
      if (confirmation || retryableSelected.length === 0) return;
    } else if (confirmation !== action || confirmCount === 0) {
      return;
    }
    setActionError(null);
    setConfirmation(null);
    setPendingAction(action);
    try {
      if (action === "retry") {
        const results = await Promise.allSettled(
          retryableSelected.map((task) => api.runMatch(task.key)),
        );
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      } else {
        let removedKeys: string[];
        if (action === "clear") {
          removedKeys = (await api.clearCompletedTasks()).keys;
        } else {
          removedKeys = [...selected];
          await api.deleteTasks(removedKeys);
        }
        if (activeKey && removedKeys.includes(activeKey)) setActiveKey(null);
        setSelected((prev) => {
          const next = new Set(prev);
          for (const key of removedKeys) next.delete(key);
          return next;
        });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      // A poll started before the mutation may still contain stale records.
      await inFlight.current;
      await refresh();
      setPendingAction(null);
    }
  }

  if (loading && !error && tasks.length === 0) {
    return <div className="text-slate-400">{t("loadingTasks")}</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-white">{t("title")}</h1>
          <p className="mt-1 text-sm text-slate-400">{t("subtitle")}</p>
        </div>
        <Link
          to="/"
          className="shrink-0 rounded-md bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          {t("fetchNew")}
        </Link>
      </div>

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm wrap-anywhere text-red-200">
          <span>{t("loadFailed")} {error}</span>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={locked}
            className="rounded-md border border-slate-600 bg-slate-800 px-3 py-1.5 text-slate-100 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
          >
            {t("common:actions.retry")}
          </button>
        </div>
      )}
      {actionError && (
        <div role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm wrap-anywhere text-red-200">
          {actionError}
        </div>
      )}

      {tasks.length === 0 ? (
        !error && (
          <div className="rounded-lg border border-dashed border-slate-700 bg-slate-800/50 px-6 py-12 text-center text-slate-400">
            {t("empty.prefix")}{" "}
            <Link to="/" className="rounded text-indigo-300 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
              {t("empty.link")}
            </Link>{" "}
            {t("empty.suffix")}
          </div>
        )
      ) : (
        <div className="rounded-lg border border-slate-700 bg-slate-800 tabular-nums">
          <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-slate-700 px-4 py-2">
            <label className="flex min-h-8 shrink-0 items-center gap-2 text-sm text-slate-300">
              <input
                type="checkbox"
                className="h-4 w-4 accent-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                checked={allSelected}
                disabled={locked}
                onChange={toggleAll}
                aria-label={t("selectAllAria")}
              />
              {selected.size > 0
                ? t("selectedCount", { count: selected.size })
                : t("selectAll")}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void runAction("retry")}
                disabled={locked || retryableSelected.length === 0}
                className="rounded-md bg-indigo-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
                title={t("retryMatchTitle")}
              >
                {pendingAction === "retry"
                  ? t("retrying")
                  : retryableSelected.length > 0
                    ? t("retryMatchN", { count: retryableSelected.length })
                    : t("retryMatch")}
              </button>
              <button
                type="button"
                onClick={(e) => askToRemove("delete", e.currentTarget)}
                disabled={locked || selected.size === 0}
                className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
              >
                {pendingAction === "delete" ? t("deleting") : t("deleteSelected")}
              </button>
              <button
                type="button"
                onClick={(e) => askToRemove("clear", e.currentTarget)}
                disabled={locked || completedCount === 0}
                className="rounded-md border border-slate-600 bg-slate-700 px-3 py-1.5 text-sm font-medium text-slate-100 hover:bg-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
                title={t("clearCompletedTitle")}
              >
                {pendingAction === "clear"
                  ? t("clearing")
                  : completedCount > 0
                    ? t("clearCompletedN", { count: completedCount })
                    : t("clearCompleted")}
              </button>
            </div>
          </div>
          {confirmation && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-700 px-4 py-3 text-sm"
              onKeyDown={(e) => {
                if (e.key === "Escape") cancelRemoval();
              }}
            >
              <p id={promptId} aria-live="polite">
                {t(confirmation === "clear" ? "clearPrompt" : "deletePrompt", { count: confirmCount })}{" "}
                <span className="text-slate-300">{t("localOnly")}</span>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  autoFocus
                  aria-describedby={promptId}
                  onClick={cancelRemoval}
                  className="rounded-md border border-slate-600 px-3 py-1.5 hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  {t("common:actions.cancel")}
                </button>
                <button
                  type="button"
                  aria-describedby={promptId}
                  onClick={() => void runAction(confirmation)}
                  disabled={!confirmCount}
                  className="rounded-md bg-red-600 px-3 py-1.5 font-medium text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
                >
                  {t(confirmation === "clear" ? "confirmClear" : "confirmDelete")}
                </button>
              </div>
            </div>
          )}

          <ul className="divide-y divide-slate-700">
            {tasks.map((task) => (
              <li key={task.key} className="flex items-center gap-3 px-4 py-3 hover:bg-slate-700/40">
                <input
                  type="checkbox"
                  className="h-4 w-4 shrink-0 accent-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                  checked={selected.has(task.key)}
                  disabled={locked}
                  onChange={() => toggleOne(task.key)}
                  aria-label={t("selectAria", { name: task.name ?? t("playlistFallback") })}
                />
                <button
                  type="button"
                  disabled={pendingAction !== null}
                  onClick={() => open(task)}
                  className="flex min-w-0 flex-1 flex-col items-start gap-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 sm:flex-row sm:items-center sm:gap-4"
                >
                  <span className="w-full min-w-0 sm:flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-slate-100">
                        {task.name ?? t("untitledPlaylist")}
                      </span>
                      <ProviderBadge provider={task.provider} className="shrink-0" />
                    </span>
                    <span className="mt-1 block text-xs wrap-anywhere text-slate-400">
                      {t("trackCount", { count: task.trackCount })}
                      {task.matched !== undefined &&
                        ` · ${t("matchedCount", { count: task.matched })}`}
                      {task.status === "matching" && task.matchProgress &&
                        ` · ${task.matchProgress.processed}/${task.matchProgress.total}`}
                      {task.error && <span className="text-red-300"> · {task.error}</span>}
                    </span>
                  </span>
                  <TaskStatusBadge status={task.status} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
