import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api";
import type { AgentSettingsView } from "../types";

type Operation = "save" | "clear" | "test";
type Feedback = { tone: "success" | "error"; text: string };

const DEFAULT_MODEL = "gpt-6.3-astra";
const focusClass = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400";
const inputClass = `w-full min-w-0 rounded-md border border-slate-500 bg-slate-900 px-3 py-2 text-slate-100 placeholder:text-slate-400 aria-invalid:border-red-400 ${focusClass}`;
const buttonClass = `rounded-md px-3 py-2 text-sm font-medium text-white disabled:opacity-50 ${focusClass}`;
const secondaryClass = `${buttonClass} bg-slate-700 hover:bg-slate-600`;

function normalizeBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || /[?#]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
      return null;
    }
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export default function AgentSettings() {
  const { t } = useTranslation("settings");
  const [settings, setSettings] = useState<AgentSettingsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    api.getAgentSettings().then((next) => {
      if (active) setSettings(next);
    }).catch((err) => {
      if (active) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; };
  }, [attempt]);

  return (
    <section className="space-y-4 rounded-lg border border-slate-700 bg-slate-800 p-4">
      <h2 className="text-lg font-semibold text-white">{t("agent.title")}</h2>
      {loadError !== null ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-red-200">
          <p className="wrap-anywhere">{t("agent.loadFailed", { error: loadError })}</p>
          <button type="button" className={secondaryClass} onClick={() => {
            setLoadError(null);
            setAttempt((n) => n + 1);
          }}>
            {t("buttons.retry")}
          </button>
        </div>
      ) : settings ? (
        <AgentForm initial={settings} />
      ) : (
        <p role="status" className="text-sm text-slate-400">{t("agent.loading")}</p>
      )}
    </section>
  );
}

function AgentForm({ initial }: { initial: AgentSettingsView }) {
  const { t } = useTranslation("settings");
  const [settings, setSettings] = useState(initial);
  const [provider, setProvider] = useState(initial.provider);
  const [models, setModels] = useState({
    codex: initial.provider === "codex" && initial.model ? initial.model : DEFAULT_MODEL,
    compatible: initial.provider === "compatible" ? initial.model : "",
  });
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl || "https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [pending, setPending] = useState<Operation | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const codex = provider === "codex";
  const model = models[provider].trim();
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const invalidUrl = !codex && !normalizedUrl;
  const keyUrl = settings.keyBaseUrl ?? settings.baseUrl;
  const sameService = settings.hasApiKey && normalizedUrl !== null && normalizedUrl === normalizeBaseUrl(keyUrl);
  // An unconfigured Codex profile opens with a suggested model, not a user edit.
  const savedModel = settings.model.trim() || (settings.provider === "codex" ? DEFAULT_MODEL : "");
  const dirty = provider !== settings.provider || model !== savedModel ||
    (!codex && (normalizedUrl !== normalizeBaseUrl(settings.baseUrl) || !!apiKey.trim()));

  async function act(action: Operation) {
    if (pending || (action !== "clear" && (!model || invalidUrl))) return;
    setPending(action);
    setFeedback(null);
    const form = codex
      ? { provider, model }
      : { provider, model, baseUrl: normalizedUrl ?? "", ...(apiKey.trim() ? { apiKey } : {}) };
    try {
      if (action === "test") {
        const result = await api.testAgentSettings(form);
        setFeedback(result.supported
          ? { tone: "success", text: t("agent.testOk", { ms: result.durationMs }) }
          : { tone: "error", text: t("agent.testFailed", { error: result.error || t("agent.unknownError") }) });
      } else {
        const next = await api.putAgentSettings(action === "clear" ? { apiKey: null } : form);
        setSettings(next);
        if (action === "save") {
          setApiKey("");
          setModels((prev) => ({ ...prev, [next.provider]: next.model }));
          if (!codex) setBaseUrl(next.baseUrl);
        }
        setFeedback({ tone: "success", text: t(action === "clear" ? "agent.cleared" : "agent.saved") });
      }
    } catch (error) {
      setFeedback({
        tone: "error",
        text: t(action === "test" ? "agent.testFailed" : "agent.requestFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    } finally {
      setPending(null);
    }
  }

  return (
    <>
      <fieldset
        disabled={pending !== null}
        aria-busy={pending !== null}
        onChange={() => setFeedback(null)}
        className="min-w-0 space-y-3 text-sm text-slate-300"
      >
        <label className="flex flex-col gap-1">
          {t("agent.provider")}
          <select className={inputClass} value={provider} onChange={(e) => {
            setProvider(e.target.value === "compatible" ? "compatible" : "codex");
            setApiKey("");
          }}>
            <option value="codex">{t("agent.codex")}</option>
            <option value="compatible">{t("agent.compatible")}</option>
          </select>
        </label>
        <p className="wrap-anywhere text-slate-400">{t(codex ? "agent.codexLogin" : "agent.warning")}</p>
        {!codex && (
          <div className="flex flex-col gap-1">
            <label htmlFor="agent-base-url">{t("agent.baseUrl")}</label>
            <input
              id="agent-base-url"
              className={inputClass}
              type="url"
              required
              value={baseUrl}
              aria-invalid={invalidUrl}
              aria-describedby={invalidUrl ? "agent-url-error" : undefined}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setApiKey("");
              }}
            />
            {invalidUrl && <p id="agent-url-error" className="text-red-300">{t("agent.invalidUrl")}</p>}
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label htmlFor="agent-model">{t("agent.model")}</label>
          <input
            id="agent-model"
            className={inputClass}
            required
            value={models[provider]}
            aria-invalid={!model}
            aria-describedby={!model ? "agent-model-error" : undefined}
            onChange={(e) => setModels({ ...models, [provider]: e.target.value })}
            autoComplete="off"
          />
          {!model && <p id="agent-model-error" className="text-red-300">{t("agent.modelRequired")}</p>}
        </div>
        {codex ? (
          <p className="text-slate-400">{t("agent.codexModel")}</p>
        ) : (
          <label className="flex flex-col gap-1">
            {t("agent.apiKey")}
            <input
              className={inputClass}
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="new-password"
              placeholder={t(sameService ? "agent.keySaved" : "agent.keyOptional")}
              aria-describedby={settings.hasApiKey ? "agent-key-service" : undefined}
            />
          </label>
        )}
        {settings.hasApiKey && (
          <p id="agent-key-service" className="wrap-anywhere text-amber-200">
            {t(codex ? "agent.codexClear" : "agent.keyService", { url: keyUrl })}
          </p>
        )}
        <p className="text-xs leading-relaxed text-amber-200">
          {t("agent.testHint")} {t(codex ? "agent.codexUsage" : "agent.billing")}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={!model || invalidUrl}
            aria-busy={pending === "save"}
            className={`${buttonClass} bg-indigo-700 hover:bg-indigo-600`}
            onClick={() => void act("save")}
          >
            {t(pending === "save" ? "agent.saving" : "agent.save")}
          </button>
          {dirty && <span className="text-amber-200">{t("unsaved")}</span>}
          {!codex && (
            <button
              type="button"
              disabled={!settings.hasApiKey}
              aria-busy={pending === "clear"}
              aria-describedby={settings.hasApiKey ? "agent-key-service" : undefined}
              className={secondaryClass}
              onClick={() => void act("clear")}
            >
              {t(pending === "clear" ? "agent.clearing" : "agent.clear")}
            </button>
          )}
          <button
            type="button"
            disabled={!model || invalidUrl}
            aria-busy={pending === "test"}
            className={secondaryClass}
            onClick={() => void act("test")}
          >
            {t(pending === "test" ? "agent.testing" : "agent.test")}
          </button>
        </div>
      </fieldset>
      {feedback && (
        <p
          role={feedback.tone === "success" ? "status" : "alert"}
          className={`wrap-anywhere text-sm ${feedback.tone === "success" ? "text-green-300" : "text-red-300"}`}
        >
          {feedback.text}
        </p>
      )}
    </>
  );
}
