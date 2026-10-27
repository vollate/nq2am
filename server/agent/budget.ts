export const AGENT_LIMITS = Object.freeze({
  llmRequests: 8,
  queries: 16,
  explorationQueries: 15, // One query is reserved for account-store verification.
  trackMs: 180000,
  requestMs: 60000,
  outputTokens: 2048,
  contextBytes: 128 * 1024,
  conclusionCorrections: 1
});

export function budgetStatus(requests: number, queries: number, deadline: number, now: number, corrections: number) {
  const llmRequestsRemaining = Math.max(0, AGENT_LIMITS.llmRequests - requests);
  const explorationQueriesRemaining = Math.max(0, AGENT_LIMITS.explorationQueries - queries);
  const deadlineRemainingMs = Math.max(0, deadline - now);
  return {
    llmRequestsRemaining,
    queriesRemaining: Math.max(0, AGENT_LIMITS.queries - queries),
    explorationQueriesRemaining,
    verificationQueryReserve: 1,
    deadlineRemainingMs,
    conclusionCorrectionsRemaining: Math.max(0, AGENT_LIMITS.conclusionCorrections - corrections),
    finishRequired:
      llmRequestsRemaining <= 2 || explorationQueriesRemaining === 0 || deadlineRemainingMs <= 30000 || corrections > 0
  };
}
