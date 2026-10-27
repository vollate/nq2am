import type { AgentAttempt, AgentSettings, AgentUsage } from "../../src/agent/types.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import type { AppleApiSession } from "../../src/index.js";
import type { AppleMatchResult, MatchPreferences } from "../../src/types.js";
import { AGENT_LIMITS, budgetStatus } from "./budget.js";
import { AgentError, ChatClient, emptyUsage, type Message, type ToolCall, type Transport } from "./llm.js";
import { AGENT_TOOLS, SYSTEM_PROMPT, ToolValidationError } from "./protocol.js";
import { AgentIOError, type AgentTrace, redact } from "./storage.js";
import { type QueryCache, TrackTools } from "./tools.js";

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
      preferences: input.prefs,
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
      input.trace
    );
    let corrections = 0;
    const runtime = () => budgetStatus(client.requests, tools.queries, deadline, now(), corrections);
    const messages: Message[] = [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: JSON.stringify({
          ...sourceContext,
          candidates: tools.initialCandidates(),
          candidateCount: input.original.candidates?.length ?? 0,
          evidenceReferenceFormat: "Copy candidateKey or successful tool result evidenceRef verbatim",
          limits: AGENT_LIMITS,
          runtime: runtime()
        })
      }
    ];
    const callIds = new Set<string>();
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
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    };
    const execute = async () => {
      for (;;) {
        // Capture admission before the request; its existing retries still consume the same hard budget.
        const concludeOnly = runtime().finishRequired;
        const assistant = await client.request(messages, AGENT_TOOLS, signal, input.trace);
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
            completion = await tools.complete(call.function.arguments);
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
                "Exploration is closed. Submit complete_match alone. no_match is valid when search evidence supports it; budget exhaustion alone means uncertain."
            });
            continue;
          }
          const output = await tools.execute(call.function.name, call.function.arguments, call.id);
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
