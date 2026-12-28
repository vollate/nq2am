import type {
  AgentAttempt,
  AgentCandidatePage,
  AgentCandidateView,
  AgentSettings,
  AgentUsage
} from "../../src/agent/types.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { detectStorefrontForTrack } from "../../src/apple/matcher.js";
import type { AppleApiSession } from "../../src/index.js";
import type { AppleMatchResult, MatchPreferences } from "../../src/types.js";
import type { AgentBatch } from "./batchReview.js";
import { AGENT_LIMITS, budgetStatus } from "./budget.js";
import { CatalogReview, modelCandidate } from "./catalogReview.js";
import { independentReview, needsReview } from "./independentReview.js";
import { AgentError, ChatClient, emptyUsage, type Message, type ToolCall, type Transport } from "./llm.js";
import { AGENT_TOOLS, CONCLUSION_TOOLS, SYSTEM_PROMPT, ToolValidationError } from "./protocol.js";
import { alternateTitleSearch, planAgentRecoverySearches } from "./recovery.js";
import { AgentIOError, type AgentTrace, redact } from "./storage.js";
import { type QueryCache, TrackTools } from "./tools.js";

export { prepareAgentBatch } from "./batchReview.js";

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
export type TrackExecution = {
  runId: string;
  settings: AgentSettings;
  original: AppleMatchResult;
  prefs: MatchPreferences;
  session: AppleApiSession;
  aliases: ArtistAliasSnapshot;
  batch?: AgentBatch;
  accountStore: string;
  cache: QueryCache;
  signal: AbortSignal;
  trace: AgentTrace;
  transport?: Transport;
  now?: () => number;
  timeoutMs?: number;
};
export type TrackExecutionResult = { result: AppleMatchResult; usage: AgentUsage; fatal: boolean };
export async function runAgentTrack(input: TrackExecution): Promise<TrackExecutionResult> {
  const now = input.now ?? Date.now;
  const timeoutMs = Math.min(input.timeoutMs ?? AGENT_LIMITS.trackMs, AGENT_LIMITS.trackMs);
  const deadline = now() + timeoutMs;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)]);
  const client = new ChatClient(input.settings, input.transport, now);
  const attempt: AgentAttempt = { runId: input.runId, model: input.settings.model, status: "running" };
  let result = input.original;
  let fatal = false;
  try {
    // Reject oversized raw context before expensive metadata parsing; never truncate it to keep running.
    const t = input.original.track;
    const sourceContext = {
      track: {
        name: t.originalName,
        artists: t.artists,
        album: t.albumName,
        albumArtist: t.albumArtist,
        durationMs: t.durationMs
      },
      preferences: {
        nativeSearch: input.prefs.nativeSearch,
        storefront: input.prefs.storefront,
        preferOriginalVersion: input.prefs.preferOriginalVersion,
        preferDurationMatch: input.prefs.preferDurationMatch,
        explicitPreference: input.prefs.explicitPreference
      },
      accountStorefront: input.accountStore
    };
    if (Buffer.byteLength(JSON.stringify(sourceContext)) > AGENT_LIMITS.contextBytes)
      throw new AgentError("Model context exceeds 128 KiB");
    const tools = new TrackTools(
      input.original,
      input.session,
      input.aliases,
      input.prefs,
      input.accountStore,
      input.cache,
      signal,
      input.trace,
      input.batch
    );
    let corrections = 0;
    let aliasSizeReported = false;
    const runtime = () => budgetStatus(client.requests, tools.queries, deadline, now(), corrections);
    const native = input.prefs.nativeSearch ? detectStorefrontForTrack(t, input.prefs.cjkDetection) : undefined;
    const review = new CatalogReview(tools, native);
    const plan = {
      track: t,
      accountStorefront: input.accountStore,
      preferences: input.prefs,
      nativeStorefronts: native ? [native] : [],
      aliases: input.aliases,
      budget: runtime()
    };
    const suggestions = planAgentRecoverySearches(plan);
    const unavailable =
      input.original.unavailableRecording && !runtime().finishRequired
        ? await abortable(tools.confirmUnavailable(), signal)
        : undefined;
    const checked =
      !unavailable && input.session.searchPage
        ? await abortable(
            review.verify(suggestions, () => !runtime().finishRequired, input.trace, alternateTitleSearch(plan)),
            signal
          )
        : [];
    signal.throwIfAborted();
    const absent = unavailable ?? review.absence();
    const initial = tools.initialCandidates();
    const candidates = initial.map(modelCandidate);
    const additionalCandidate = tools.additionalCandidate();
    // Only compress an identical, already presented view in this conversation.
    // Catalog pages, evidence admission and traces retain the original results.
    const visible = [...initial, ...(additionalCandidate ? [additionalCandidate] : [])];
    const seen = new Map(visible.map((c) => [c.candidateKey, JSON.stringify(modelCandidate(c))]));
    const present = (c: AgentCandidateView) => {
      const view = modelCandidate(c);
      const fingerprint = JSON.stringify(view);
      if (seen.get(c.candidateKey) === fingerprint) return { candidateKey: c.candidateKey, unchanged: true };
      seen.set(c.candidateKey, fingerprint);
      return view;
    };
    const exactLeads = visible.filter(
      ({ assessment: a }) =>
        a &&
        !a.blockers.length &&
        a.titleNormalizedEqual &&
        a.artistIdentity === "supported" &&
        a.duration === "agrees" &&
        a.version === "agree"
    );
    const reviewedLocalRelease = tools.reviewedLocalRelease();
    const artistReview =
      !absent && !runtime().finishRequired ? await abortable(tools.inspectCredits(), signal) : undefined;
    const creditDispute =
      !!artistReview &&
      !artistReview.links &&
      !exactLeads.length &&
      !checked.length &&
      input.original.retrieval?.outcome === "success" &&
      !input.original.retrieval.earlyStopped &&
      visible.every((c) => c.assessment?.blockers.length);
    const messages: Message[] = [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: JSON.stringify({
          ...sourceContext,
          candidates,
          // Avoid paying for the same lookup on credit-only disputes. Previous
          // queries are context, never a substitute for fresh negative evidence.
          priorArtistSearches:
            !checked.length && input.original.retrieval?.outcome === "success" && !input.original.retrieval.earlyStopped
              ? input.original.retrieval.queries
                  .filter((q) => q.status === "success" && q.variant === "original_primary_artist")
                  .map((q) => [q.storefront, q.term, q.candidateCount])
              : undefined,
          additionalCandidate,
          ...(exactLeads.length ? { agreeingCandidates: exactLeads.map((c) => c.candidateKey) } : {}),
          artistReview,
          reviewedLocalRelease,
          checkedSearches: checked.length ? checked : undefined,
          timingReview: review.timingReview(),
          searchStatus: reviewedLocalRelease
            ? "Prefer the credited account release if version and duration agree. Do not repeat searches for this confirmed credit."
            : creditDispute
              ? "Artist check complete. Pursue a specific new credit or release lead if available. Otherwise submit no_match citing the blocked candidates. Do not repeat these names."
              : checked.length
                ? review.scopeComplete
                  ? "Required searches complete. Decide from these results; cite the checked searches for no_match if only unrelated hits remain."
                  : "Incomplete scope. Follow concrete leads only. If no candidate is verifiable, submit no_match without claiming catalog absence."
                : undefined,
          suggestedSearches:
            reviewedLocalRelease || artistReview?.links || creditDispute || review.scopeComplete
              ? undefined
              : checked.length
                ? planAgentRecoverySearches({
                    ...plan,
                    budget: runtime(),
                    searched: checked.map(({ query, nextOffset }) => ({ ...query, nextOffset }))
                  })
                : suggestions,
          candidateCount: input.original.candidates?.length ?? 0,
          evidenceReferenceFormat: 'Copy bare IDs only, e.g. ["candidate-1"] if shown. No explanation in evidence.',
          limits: AGENT_LIMITS,
          runtime: runtime()
        })
      }
    ];
    const callIds = new Set(checked.map(({ evidenceRef }) => evidenceRef));
    if (artistReview) callIds.add("artist-check");
    const respond = async (call: ToolCall, output: object, started: number, error?: object) => {
      signal.throwIfAborted();
      const result = { ...output, ok: !error, ...(error ? { error } : { evidenceRef: call.id }), runtime: runtime() };
      await input.trace({
        event: "tool_result",
        tool_call_id: call.id,
        result,
        ...(error ? { error } : {}),
        durationMs: now() - started
      });
      signal.throwIfAborted();
      const content =
        "candidates" in output && Array.isArray(output.candidates)
          ? { ...result, candidates: output.candidates.map(present) }
          : result;
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(content) });
    };
    const execute = async (): ReturnType<TrackTools["complete"]> => {
      if (absent) {
        await input.trace({ event: "retrieval_decision", conclusion: absent });
        return { conclusion: absent };
      }
      for (;;) {
        // Capture admission before the request; its existing retries still consume the same hard budget.
        const concludeOnly = runtime().finishRequired;
        const assistant = await client.request(
          messages,
          concludeOnly ? CONCLUSION_TOOLS : AGENT_TOOLS,
          signal,
          input.trace
        );
        signal.throwIfAborted();
        messages.push(assistant);
        const calls = assistant.tool_calls;
        for (const call of calls) {
          if (callIds.has(call.id)) throw new AgentError("Duplicate tool call id");
          callIds.add(call.id);
        }
        if (calls.some((call) => call.function.name === "complete_match")) {
          if (calls.length !== 1) throw new AgentError("complete_match must be the only call");
          const call = calls[0];
          const started = now();
          await input.trace({ event: "tool_request", call });
          let completion: Awaited<ReturnType<TrackTools["complete"]>>;
          try {
            completion = await tools.complete(call.function.arguments, review.timingReview());
          } catch (error) {
            // Do not recover IO, cancellation, security or provider failures as model formatting mistakes.
            if (!(error instanceof ToolValidationError)) throw error;
            signal.throwIfAborted();
            const correctable =
              corrections < AGENT_LIMITS.conclusionCorrections &&
              client.requests < AGENT_LIMITS.llmRequests &&
              now() < deadline;
            if (correctable) corrections++;
            await respond(call, {}, started, {
              code: error.code,
              message: error.message,
              issues: error.issues,
              ...tools.allowedEvidence(),
              correctionOffered: correctable
            });
            if (!correctable) throw error;
            continue;
          }
          const proposed = completion.conclusion;
          // A blocked selection or a plausible unresolved credit carries its own
          // assessment. Never replace that rejection with a catalog absence claim.
          if (proposed.outcome === "no_match" && !proposed.assessment) {
            completion = {
              conclusion: review.absence(proposed.evidence) ?? {
                ...proposed,
                reason: "No verified match from the available evidence. Original selection preserved."
              }
            };
          }
          const { conclusion, selected } = completion;
          if (
            selected &&
            conclusion.outcome === "matched" &&
            conclusion.assessment &&
            needsReview(conclusion.assessment)
          ) {
            attempt.review = await independentReview(
              client,
              t,
              selected,
              conclusion,
              signal,
              input.trace,
              deadline - now(),
              completion.account
            );
            if (attempt.review.verdict === "budget") throw new AgentError("Independent review budget exhausted");
            if (attempt.review.verdict === "reject") {
              completion = {
                conclusion: {
                  outcome: "no_match",
                  reason: `Independent recording review: ${attempt.review.verdict}. Original selection preserved.`,
                  assessment: conclusion.assessment,
                  evidence: conclusion.evidence
                }
              };
            }
          }
          await respond(call, completion.conclusion, started);
          return completion;
        }
        for (const call of calls) {
          signal.throwIfAborted();
          const started = now();
          await input.trace({ event: "tool_request", call });
          if (
            concludeOnly ||
            client.requests > AGENT_LIMITS.llmRequests - 2 ||
            tools.queries >= AGENT_LIMITS.explorationQueries ||
            now() >= deadline - 30000
          ) {
            await respond(call, {}, started, {
              code: "FINISH_REQUIRED",
              message:
                "Exploration is closed. Submit complete_match alone: matched for a verified recording, otherwise no_match. A budget limit is not evidence of absence."
            });
            continue;
          }
          let output: unknown;
          try {
            output = await tools.execute(call.function.name, call.function.arguments, call.id);
          } catch (error) {
            // A large alias batch is a recoverable formatting error, never a
            // successful lookup. No truncation, group selection or evidence.
            // Permit one explanation inside the remaining HTTP/time limits.
            const issue = error instanceof ToolValidationError ? error.issues[0] : undefined;
            if (
              aliasSizeReported ||
              call.function.name !== "lookup_artist_aliases" ||
              !(error instanceof ToolValidationError) ||
              error.issues.length !== 1 ||
              issue?.path !== "names" ||
              issue.maximum === undefined ||
              (issue.actual ?? 0) <= issue.maximum
            )
              throw error;
            aliasSizeReported = true;
            await respond(call, {}, started, {
              code: error.code,
              issues: error.issues,
              message: `No names checked. Use at most ${issue.maximum} unchecked names or conclude from existing evidence.`
            });
            continue;
          }
          if (call.function.name === "search_apple_music") {
            const page = output as AgentCandidatePage;
            review.observe(JSON.parse(call.function.arguments), page, call.id);
            const timingReview = review.timingReview();
            if (timingReview) output = { ...page, timingReview };
          }
          await respond(call, output as object, started);
        }
        if (corrections > 0)
          throw new AgentError("Conclusion correction must submit complete_match without further queries");
      }
    };
    const { conclusion, selected } = await abortable(execute(), signal);
    signal.throwIfAborted();
    attempt.status = "completed";
    attempt.outcome = conclusion.outcome;
    if (conclusion.absence) attempt.absence = conclusion.absence;
    attempt.reason = redact(conclusion.reason, [input.settings.apiKey ?? ""]) as string;
    attempt.evidence = redact(conclusion.evidence, [input.settings.apiKey ?? ""]) as string[];
    if (conclusion.assessment)
      attempt.assessment = redact(conclusion.assessment, [input.settings.apiKey ?? ""]) as typeof conclusion.assessment;
    if (selected && conclusion.outcome === "matched") result = tools.applied(selected);
  } catch (error) {
    if (error instanceof AgentIOError) throw error;
    attempt.status = input.signal.aborted ? "cancelled" : "failed";
    attempt.error = signal.aborted
      ? input.signal.aborted
        ? "Agent cancelled"
        : "Track time limit exceeded"
      : error instanceof AgentError || error instanceof ToolValidationError
        ? error.message
        : "Invalid Agent response or tool arguments";
    fatal = error instanceof AgentError && error.fatal;
    await input.trace({ event: "validation_or_execution_error", error: attempt.error });
  }
  attempt.completedAt = new Date(now()).toISOString();
  const usage =
    client.usage.requests === client.requests ? { ...client.usage } : { ...emptyUsage(), requests: client.requests };
  await input.trace({ event: "track_complete", attempt, usage });
  return { result: { ...result, agentAttempt: attempt }, usage, fatal };
}
