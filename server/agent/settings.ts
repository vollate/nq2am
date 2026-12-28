import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentSettings, AgentSettingsView } from "../../src/agent/types.js";
import { getDataDir } from "../../src/dataDir.js";
import { isCodexModel, validateBaseUrl } from "./security.js";
import { atomicJson } from "./storage.js";

const DEFAULT_URL = "https://api.openai.com/v1";

export function codexSettings(model = "gpt-6.3-astra"): AgentSettings {
  if (!isCodexModel(model)) throw new Error("Invalid Codex model");
  return { provider: "codex", model };
}

export function parseSettings(value: unknown, previous: AgentSettings): AgentSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid settings");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !["provider", "baseUrl", "model", "apiKey"].includes(key)))
    throw new Error("Unknown setting");
  const legacyFields = Object.hasOwn(body, "baseUrl") || Object.hasOwn(body, "apiKey");
  const previousProvider = previous.provider ?? "codex";
  const provider = body.provider === undefined ? (legacyFields ? "compatible" : previousProvider) : body.provider;
  const model = body.model === undefined ? (provider === previousProvider ? previous.model : "") : body.model;
  if (typeof model !== "string" || model.length > 200 || /[\r\n]/.test(model)) throw new Error("Invalid model");
  if (provider === "codex") {
    if (legacyFields) throw new Error("Codex uses only the local ChatGPT login");
    return codexSettings(model.trim());
  }
  if (provider !== "compatible") throw new Error("Invalid provider");
  const baseUrl = validateBaseUrl(body.baseUrl === undefined ? (previous.baseUrl ?? DEFAULT_URL) : body.baseUrl);
  const key = body.apiKey;
  if (key !== undefined && key !== null && (typeof key !== "string" || key.length > 8192 || /[\r\n]/.test(key)))
    throw new Error("Invalid API key");
  // An omitted key is retained, but remains bound to the URL where it was supplied.
  const apiKey = key === undefined ? previous.apiKey : typeof key === "string" ? key.trim() || undefined : undefined;
  const keyBaseUrl =
    key === undefined && previous.provider !== "codex" ? (previous.keyBaseUrl ?? previous.baseUrl) : baseUrl;
  return { provider, baseUrl, model: model.trim(), ...(apiKey ? { apiKey, keyBaseUrl } : {}) };
}

export function publicSettings(settings: AgentSettings): AgentSettingsView {
  return {
    provider: settings.provider ?? "codex",
    baseUrl: settings.baseUrl ?? "",
    model: settings.model,
    hasApiKey: !!settings.apiKey,
    keyBaseUrl: settings.apiKey ? (settings.keyBaseUrl ?? settings.baseUrl) : undefined,
    configured: !!settings.model
  };
}

export class AgentSettingsStore {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly path = join(getDataDir(), "agent-settings.json")) {}
  async get(): Promise<AgentSettings> {
    try {
      const saved = JSON.parse(await readFile(this.path, "utf8"));
      // Binding metadata is private to the settings store, not writable via a settings request.
      const binding = saved?.keyBaseUrl;
      if (binding !== undefined) delete saved.keyBaseUrl;
      const settings = parseSettings(saved, { provider: "codex", model: "" });
      if (binding !== undefined && settings.apiKey) settings.keyBaseUrl = validateBaseUrl(binding);
      // Never start paid matching from an unversioned API profile. Preserve it on disk until an explicit save.
      if (saved.provider === undefined && settings.provider === "compatible")
        return { ...settings, provider: undefined, model: "" };
      return settings;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { provider: "codex", model: "" };
      throw new Error("Cannot read Agent settings");
    }
  }
  put(value: unknown): Promise<AgentSettingsView> {
    const next = this.chain.then(async () => {
      const settings = parseSettings(value, await this.get());
      await atomicJson(this.path, settings);
      return publicSettings(settings);
    });
    this.chain = next.catch(() => {});
    return next;
  }
}
export const agentSettings = new AgentSettingsStore();
