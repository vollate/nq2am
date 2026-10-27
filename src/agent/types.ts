/** Shared, JSON-only Agent API contracts. Credentials never appear in task state. */
export type AgentSettings = { baseUrl: string; model: string; apiKey?: string };
export type AgentSettingsView = { baseUrl: string; model: string; hasApiKey: boolean; configured: boolean };
export type AgentSettingsUpdate = { baseUrl?: string; model?: string; apiKey?: string | null };
export type AgentOutcome = "matched" | "no_match" | "uncertain";
export type AgentAttempt = {
  runId: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  outcome?: AgentOutcome;
  reason?: string;
  evidence?: string[];
  assessment?: AgentCandidateAssessment;
  model: string;
  completedAt?: string;
  error?: string;
};
export type AgentUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  requests: number;
};
export type AgentRun = {
  runId: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  indices: number[];
  total: number;
  processed: number;
  currentIndex?: number;
  matched: number;
  noMatch: number;
  uncertain: number;
  failed: number;
  model: string;
  logDir: string;
  promptVersion: string;
  prefixHash: string;
  prefixBytes: number;
  usage: AgentUsage;
  error?: string;
};
export type AgentConclusion = {
  outcome: AgentOutcome;
  candidateKey?: string;
  reason: string;
  evidence: string[];
  assessment?: AgentCandidateAssessment;
};
export type AgentCandidateAssessment = {
  title: { source: string; candidate: string; normalizedEqual: boolean };
  artistIdentity: {
    status: "supported" | "unknown" | "ambiguous";
    pairs: Array<{ source: string; candidate: string; basis: "normalized_name" | "reviewed_alias" | "snapshot_alias" }>;
    snapshotVersion: string | null;
  };
  version: "agree" | "named_omit" | "structural_omit" | "conflict";
  duration: { status: "agrees" | "mismatch" | "unknown"; deltaMs: number | null; similarity: number | null };
  accountAvailability: "account_candidate" | "requires_verification" | "verified" | "unverified";
  blockers: string[];
};
export type AgentAliasResult = {
  available: boolean;
  version: string | null;
  results: Array<{
    name: string;
    status: "found" | "ambiguous" | "not_found" | "unavailable";
    groups: Array<{ aliases: string[]; truncated: boolean }>;
    truncated: boolean;
  }>;
};
export type AgentCandidateView = {
  candidateKey: string;
  name: string;
  artistName: string;
  albumName?: string;
  durationMs?: number;
  isrc?: string;
  storefront?: string;
  releaseDate?: string;
  assessment?: {
    titleNormalizedEqual: boolean;
    artistIdentity: AgentCandidateAssessment["artistIdentity"]["status"];
    version: AgentCandidateAssessment["version"];
    duration: AgentCandidateAssessment["duration"]["status"];
    durationDeltaMs: number | null;
    blockers: string[];
  };
};
export type AgentCandidatePage = {
  candidates: AgentCandidateView[];
  total: number | null;
  offset: number;
  hasMore?: boolean | null;
  nextOffset?: number | null;
};
export type AgentToolResult = AgentAliasResult | AgentCandidatePage | AgentConclusion;
export type AgentConnectionTest = { supported: boolean; durationMs: number; error?: string };
