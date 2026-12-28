import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api";
import type { AgentSettingsView } from "../types";

export default function AgentSettings() {
  const { t } = useTranslation("settings");
  const [settings, setSettings] = useState<AgentSettingsView | null>(null);
  const [provider, setProvider] = useState<AgentSettingsView["provider"]>("codex");
  const [models, setModels] = useState({ codex: "gpt-6.3-astra", compatible: "" });
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const codex = provider === "codex";
  const model = models[provider];
  const sameService = settings?.keyBaseUrl === baseUrl.trim();

  useEffect(() => {
    let active = true;
    api.getAgentSettings().then((next) => {
      if (!active) return;
      setSettings(next);
      setProvider(next.provider);
      if (next.baseUrl) setBaseUrl(next.baseUrl);
      if (next.model) setModels((prev) => ({ ...prev, [next.provider]: next.model }));
    }).catch((error: Error) => { if (active) setMessage(error.message); });
    return () => { active = false; };
  }, []);

  async function act(action: "save" | "clear" | "test") {
    setBusy(true);
    setMessage("");
    const form = codex
      ? { provider, model: model.trim() }
      : { provider, model: model.trim(), baseUrl: baseUrl.trim(), ...(apiKey ? { apiKey } : {}) };
    try {
      if (action === "test") {
        const result = await api.testAgentSettings(form);
        setMessage(result.supported
          ? t("agent.testOk", { ms: result.durationMs })
          : t("agent.testFailed", { error: result.error || t("agent.unknownError") }));
      } else {
        const next = await api.putAgentSettings(action === "clear" ? { apiKey: null } : form);
        setSettings(next);
        setApiKey("");
        if (action === "save" && !codex) setBaseUrl(next.baseUrl);
        setMessage(t(action === "clear" ? "agent.cleared" : "agent.saved"));
      }
    } catch (error) {
      setMessage(t(action === "test" ? "agent.testFailed" : "agent.requestFailed", {
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally { setBusy(false); }
  }

  const inputClass = "w-full rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100";
  return <section className="space-y-4 rounded-lg border border-slate-700 bg-slate-800 p-4">
    <h2 className="text-lg font-semibold text-white">{t("agent.title")}</h2>
    <fieldset disabled={busy || !settings} onChange={() => setMessage("")} className="space-y-3 disabled:opacity-60">
      <label className="block text-sm text-slate-300">{t("agent.provider")}
        <select className={inputClass} value={provider} onChange={(e) => {
          setProvider(e.target.value === "compatible" ? "compatible" : "codex");
          setApiKey("");
        }}>
          <option value="codex">{t("agent.codex")}</option>
          <option value="compatible">{t("agent.compatible")}</option>
        </select>
      </label>
      <p className="text-sm text-slate-400">{t(codex ? "agent.codexLogin" : "agent.warning")}</p>
      {!codex && <label className="block text-sm text-slate-300">{t("agent.baseUrl")}
        <input className={inputClass} type="url" value={baseUrl} onChange={(e) => {
          setBaseUrl(e.target.value);
          setApiKey("");
        }} />
      </label>}
      <label className="block text-sm text-slate-300">{t("agent.model")}
        <input className={inputClass} value={model} onChange={(e) => setModels({ ...models, [provider]: e.target.value })} autoComplete="off" />
      </label>
      {codex ? <p className="text-sm text-slate-400">{t("agent.codexModel")}</p> :
        <label className="block text-sm text-slate-300">{t("agent.apiKey")}
          <input className={inputClass} type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password"
            placeholder={t(sameService && settings?.hasApiKey ? "agent.keySaved" : "agent.keyOptional")} />
        </label>}
      {codex && settings?.hasApiKey && <p className="text-sm text-amber-200">{t("agent.codexClear")}</p>}
      <div className="flex flex-wrap gap-3">
        <button type="button" disabled={!model.trim()} className="rounded bg-indigo-500 px-3 py-2 text-white disabled:opacity-50" onClick={() => void act("save")}>{t("agent.save")}</button>
        {!codex && <button type="button" disabled={!settings?.hasApiKey} className="rounded bg-slate-700 px-3 py-2 text-white disabled:opacity-50" onClick={() => void act("clear")}>{t("agent.clear")}</button>}
        <button type="button" disabled={!model.trim()} className="rounded bg-slate-700 px-3 py-2 text-white disabled:opacity-50" onClick={() => void act("test")}>{t("agent.test")}</button>
      </div>
    </fieldset>
    <p className="text-xs text-amber-200">{t("agent.testHint")} {t(codex ? "agent.codexUsage" : "agent.billing")}</p>
    {message && <p role="status" className="break-words text-sm text-slate-200">{message}</p>}
  </section>;
}
