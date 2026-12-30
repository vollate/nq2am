import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api";
import { useAuth } from "../auth";
import MatchingSettings from "../components/MatchingSettings";
import AgentSettings from "../components/AgentSettings";
import type { MusicProvider } from "../types";

const PROVIDER_IDS: MusicProvider[] = ["qq", "netease", "apple"];
const PROVIDER_COLORS: Record<MusicProvider, string> = {
  qq: "bg-green-400",
  netease: "bg-red-400",
  apple: "bg-pink-400",
};

export default function SettingsPage() {
  const { t } = useTranslation("settings");
  const { status, error: authError, setStatus, refresh } = useAuth();
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<MusicProvider | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function retry() {
    setChecking(true);
    try {
      await refresh();
    } finally {
      setChecking(false);
    }
  }

  async function toggle(provider: MusicProvider) {
    if (!status || authError || checking || pending !== null) return;
    setError(null);
    setPending(provider);
    try {
      const next = status[provider]
        ? await api.logout(provider)
        : await api.login(provider);
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-white">{t("title")}</h1>
        <p className="mt-1 text-sm text-slate-400">
          {t("subtitle")}
        </p>
      </div>

      {(error || authError) && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-200">
          <div className="min-w-0 wrap-anywhere">
            {error && <p>{error}</p>}
            {authError && <p>{t("connection.failed", { error: authError })}</p>}
          </div>
          {authError && (
            <button
              type="button"
              disabled={checking || pending !== null}
              onClick={retry}
              className="rounded-md bg-slate-700 px-3 py-2 font-medium text-white hover:bg-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50"
            >
              {checking ? t("connection.checking") : t("buttons.retry")}
            </button>
          )}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        {PROVIDER_IDS.map((id) => {
          const name = t(`providers.${id}.name`);
          const connected = authError || checking ? undefined : status?.[id];
          const busy = pending === id;
          return (
            <div
              key={id}
              className="flex flex-col gap-3 rounded-lg border border-slate-700 bg-slate-800 p-4"
            >
              <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
                <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-full ${PROVIDER_COLORS[id]}`} />
                {name}
              </h2>
              <p className="text-sm text-slate-400">
                {t(`providers.${id}.description`)}
              </p>
              <div className="mt-auto flex min-h-9 flex-wrap items-center justify-between gap-2">
                <span role="status" className={`text-sm ${connected ? "text-green-300" : "text-slate-400"}`}>
                  {connected === undefined
                    ? t(authError && !checking ? "connection.unknown" : "connection.checking")
                    : t(connected ? "connection.connected" : "connection.notConnected")}
                </span>
                {connected !== undefined && (
                  <button
                    type="button"
                    onClick={() => toggle(id)}
                    disabled={pending !== null}
                    aria-busy={busy}
                    aria-label={t(connected ? "buttons.logOutProvider" : "buttons.logInProvider", { name })}
                    className={`rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-50 ${
                      connected
                        ? "bg-slate-700 text-slate-100 hover:bg-slate-600"
                        : "bg-indigo-700 text-white hover:bg-indigo-600"
                    }`}
                  >
                    {busy
                      ? t(connected ? "buttons.loggingOut" : "buttons.openingBrowser")
                      : t(connected ? "buttons.logOut" : "buttons.logIn")}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <AgentSettings />
      <MatchingSettings />
    </div>
  );
}
