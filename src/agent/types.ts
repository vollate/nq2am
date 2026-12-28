/** Shared, JSON-only Agent API contracts. Credentials never appear in task state. */
export type AgentProvider = "codex" | "compatible";
export type AgentSettings =
  | { provider: "codex"; model: string; baseUrl?: never; apiKey?: never }
  | { provider?: "compatible"; baseUrl: string; model: string; apiKey?: string; keyBaseUrl?: string };
export type AgentSettingsView = {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  keyBaseUrl?: string;
  configured: boolean;
};
export type AgentSettingsUpdate = {
  provider?: AgentProvider;
  baseUrl?: string;
  model?: string;
  apiKey?: string | null;
};
export type AgentOutcome = "matched" | "no_match";
export type AgentAttempt = {
  runId: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  /** Older persisted reports can still contain the pre-binary outcome. */
  outcome?: AgentOutcome | "uncertain";
  /** Only a server-verified scoped absence. A no_match alone is not an absence claim. */
  absence?: { scope: "catalog" | "release" | "storefront_isrc"; storefronts: string[] };
  reason?: string;
  evidence?: string[];
  assessment?: AgentCandidateAssessment;
  /** A second, isolated model context can veto a conditional selection, never pick a song. */
  review?: { candidateKey: string; verdict: "support" | "reject" | "budget" | "conflict" | "insufficient" };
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
  /** Read-only compatibility with historical run summaries. */
  uncertain?: number;
  failed: number;
  provider?: AgentProvider;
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
  absence?: AgentAttempt["absence"];
  candidateKey?: string;
  reason: string;
  evidence: string[];
  assessment?: AgentCandidateAssessment;
};
export type AgentCandidateAssessment = {
  title: { source: string; candidate: string; normalizedEqual: boolean };
  artistIdentity: {
    status: "supported" | "unknown" | "ambiguous";
    pairs: Array<{
      source: string;
      candidate: string;
      basis:
        | "normalized_name"
        | "reviewed_alias"
        | "snapshot_alias"
        | "reviewed_release"
        | "anchored_alias"
        | "anchored_name"
        | "catalog_credit";
    }>;
    releaseCredit?: { source: string; pairs: [string, string][] };
    anchors?: string[];
    trackRoles?: { vocalists: string[]; billedGroups: string[]; songType?: string };
    catalogCredit?: {
      source: "vocadb" | "utaitedb" | "touhoudb";
      albumId: number;
      songId: number;
      disc: number;
      track: number;
    };
    snapshotVersion: string | null;
  };
  version: "agree" | "named_omit" | "structural_omit" | "conflict";
  duration: { status: "agrees" | "mismatch" | "unknown"; deltaMs: number | null; similarity: number | null };
  accountAvailability: "account_candidate" | "requires_verification" | "verified" | "unverified";
  mappingBasis?: "account_metadata" | "localized_catalog_id" | "localized_credits";
  /** Conditional proof used by the account entry, separate from the native recording's own credits. */
  accountEvidence?: Pick<AgentCandidateAssessment, "artistIdentity" | "versionBasis">;
  versionBasis?: "cover_release" | "catalog_remix" | "release_edition";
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
    reviewedReleaseCredit?: boolean;
    creditBasis?: string[];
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
