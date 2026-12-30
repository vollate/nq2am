import { useTranslation } from "react-i18next";
import { NavLink } from "react-router";
import { useAuth } from "../auth";
import { useTasks } from "../tasks";
import LanguageSwitcher from "./LanguageSwitcher";

const focusClass = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400";

export default function Navbar() {
  const { t } = useTranslation();
  const { status } = useAuth();
  const { tasks, activeKey } = useTasks();

  const activeTask = activeKey
    ? tasks.find((t) => t.key === activeKey)
    : undefined;
  const resumeHref =
    activeTask &&
    (activeTask.status === "fetched"
      ? `/playlist/${encodeURIComponent(activeTask.key)}`
      : `/match/${encodeURIComponent(activeTask.key)}`);

  const resumeName = activeTask?.name || t("nav.playlistFallback");
  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `inline-flex h-11 items-center rounded-md px-2 text-sm font-medium whitespace-nowrap transition-colors motion-reduce:transition-none max-[23rem]:px-1 max-[23rem]:text-xs sm:h-8 sm:px-3 ${focusClass} ${
      isActive
        ? "bg-slate-700 text-white"
        : "text-slate-300 hover:text-white hover:bg-slate-700/60"
    }`;

  return (
    <header className="sticky top-0 z-40 h-14 border-b border-slate-700 bg-slate-800/95 backdrop-blur">
      <div className="mx-auto flex h-full max-w-6xl items-center justify-between px-2 sm:px-4">
        <NavLink
          to="/"
          className={`inline-flex h-11 items-center rounded-md font-bold tracking-tight text-white max-[23rem]:text-sm sm:h-8 sm:text-lg ${focusClass}`}
        >
          {t("appName")}
        </NavLink>

        <nav className="flex items-center gap-0.5 sm:gap-1">
          <NavLink to="/" end className={linkClass}>
            {t("nav.fetch")}
          </NavLink>
          <NavLink to="/tasks" className={linkClass}>
            {t("nav.tasks")}
            {tasks.length > 0 && (
              <span className="ml-1 rounded-full bg-slate-600 px-1 py-0.5 text-xs text-slate-100 tabular-nums sm:ml-1.5 sm:px-1.5">
                {tasks.length}
              </span>
            )}
          </NavLink>
          <NavLink to="/settings" className={linkClass}>
            {t("nav.settings")}
          </NavLink>
        </nav>

        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {activeTask && resumeHref && (
            <NavLink
              to={resumeHref}
              className={`hidden h-8 min-w-0 max-w-[180px] items-center gap-1.5 rounded-md bg-slate-700/60 px-2.5 text-xs text-slate-200 hover:bg-slate-700 sm:flex ${focusClass}`}
              title={t("nav.resumeTitle", { name: resumeName })}
            >
              <span className="shrink-0 text-slate-300">{t("nav.resume")}</span>
              <span className="truncate">{resumeName}</span>
            </NavLink>
          )}
          <LanguageSwitcher />
          <StatusDot label={t("provider.qq")} connected={status?.qq} />
          <StatusDot label={t("provider.netease")} connected={status?.netease} />
          <StatusDot label={t("provider.apple")} connected={status?.apple} />
        </div>
      </div>
    </header>
  );
}

function StatusDot({ label, connected }: { label: string; connected?: boolean }) {
  const { t } = useTranslation();
  const status = connected === undefined
    ? t("status.unknown")
    : connected ? t("status.connected") : t("status.disconnected");
  const description = t("status.provider", { provider: label, status });

  return (
    <div className="hidden items-center gap-1 whitespace-nowrap text-xs text-slate-300 lg:flex" title={description}>
      <svg
        aria-hidden="true"
        className={`size-3.5 ${connected ? "text-green-400" : "text-slate-400"}`}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {connected === undefined ? (
          <circle cx="8" cy="8" r="5" strokeDasharray="1 4" />
        ) : (
          <path d={connected ? "M2 8l4 4 8-8" : "M3 8h10"} />
        )}
      </svg>
      <span aria-hidden="true">{label}</span>
      <span className="sr-only">{description}</span>
    </div>
  );
}
