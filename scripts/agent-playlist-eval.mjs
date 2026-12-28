// pnpm exec tsx scripts/agent-playlist-eval.mjs --playlist FILE [--report FILE] [--agent --codex] [--verify-store] [--workers 1|2] [--out NEW_FILE]
import { open, readFile } from "node:fs/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { addUsage, emptyUsage } from "../server/agent/llm.ts";
import { PREFIX_HASH, PROMPT_VERSION } from "../server/agent/protocol.ts";
import { prepareAgentBatch, runAgentTrack } from "../server/agent/runner.ts";
import { codexSettings } from "../server/agent/settings.ts";
import { createAppleApiSession } from "../src/apple/api.ts";
import { loadArtistAliasCatalogSnapshot } from "../src/apple/artistAliasCatalog.ts";
import { matchAppleMusic } from "../src/apple/matcher.ts";
import { DEFAULT_MATCH_PREFERENCES as prefs } from "../src/types.ts";

const settings = codexSettings();
const statuses = ["matched", "ambiguous", "score_rejected", "not_found", "request_failed", "not_implemented"];
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const elapsed = (start) => Math.round(performance.now() - start);
let stage =
  "arguments: --playlist FILE [--report FILE] [--agent --codex] [--verify-store] [--workers 1|2] [--out NEW_FILE]";

function validateReport(report, playlist, verifyOnly) {
  if (
    report.provider !== playlist.provider ||
    report.playlistId !== playlist.id ||
    !Array.isArray(report.results) ||
    report.results.length !== playlist.tracks.length ||
    !report.results.every(
      (row, index) =>
        statuses.includes(row.status) &&
        (verifyOnly || !row.agentAttempt) &&
        (row.selectionSource === undefined ||
          row.selectionSource === "auto" ||
          (verifyOnly && row.selectionSource === "agent")) &&
        (row.status === "matched" || (!row.appleMusicId && !row.selectedId)) &&
        isDeepStrictEqual(row.track, playlist.tracks[index])
    )
  )
    throw new Error();
}

function counts(rows, key) {
  const totals = {};
  for (const row of rows) totals[row[key]] = (totals[row[key]] ?? 0) + 1;
  return totals;
}

// Use fixed buckets only. Tool-call IDs are scoped to a track and may repeat
// across workers; no correlation table, names, prompts or provider data needed.
function cooperationStats() {
  const aliases = () => ({ calls: 0, completed: 0, found: 0, ambiguous: 0, not_found: 0, unavailable: 0 });
  const stats = {
    requests: { selector: 0, reviewer: 0 },
    selectorRequestsWithTimingReview: 0,
    aliases: { specialist: aliases(), model: aliases() },
    artistReviews: 0,
    recoverySearches: { album: 0, title: 0 }
  };
  function observe({ event, body, call, origin, result, role }) {
    if (event === "request") {
      const reviewer = body.tools?.some((tool) => tool.function?.name === "review_recording");
      stats.requests[reviewer ? "reviewer" : "selector"]++;
      // Count contexts containing the structured field, not occurrences of its name in the system prompt.
      if (
        !reviewer &&
        body.messages.some(
          ({ role, content }) => (role === "user" || role === "tool") && content?.includes('"timingReview":[')
        )
      )
        stats.selectorRequestsWithTimingReview++;
    } else if (event === "artist_review") stats.artistReviews++;
    else if (event === "recovery_search" && (role === "album" || role === "title")) stats.recoverySearches[role]++;
    else if (event === "tool_request" && call.function.name === "lookup_artist_aliases") {
      stats.aliases[origin === "specialist" ? "specialist" : "model"].calls++;
    } else if (event === "tool_result" && result.ok && Array.isArray(result.results)) {
      const bucket = stats.aliases[origin === "specialist" ? "specialist" : "model"];
      bucket.completed++;
      for (const { status } of result.results) {
        if (["found", "ambiguous", "not_found", "unavailable"].includes(status)) bucket[status]++;
      }
    }
  }
  return { stats, observe };
}

// Verify the addable IDs returned by the matcher, never write to the library.
// Keep per-track counts even when multiple tracks use the same Apple song.
async function verifyStore(results, apple, storefront) {
  const rows = results.filter((r) => r.status === "matched");
  const ids = [...new Set(rows.map((r) => r.appleMusicId).filter(Boolean))];
  const songs = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    for (const song of await apple.songsByIds(ids.slice(i, i + 50), storefront)) songs.set(song.id, song.attributes);
  }
  let present = 0,
    playable = 0,
    sameIsrc = 0,
    verified = 0;
  for (const row of rows) {
    const attrs = songs.get(row.appleMusicId);
    if (!attrs) continue;
    present++;
    const play = attrs.playParams?.id === row.appleMusicId && attrs.playParams?.kind === "song";
    const selected = row.candidates?.find(
      (c) => c.id === row.selectedId && c.addableId === row.appleMusicId && c.addableStorefront === storefront
    );
    const recording = !!selected?.isrc && selected.isrc === attrs.isrc;
    if (play) playable++;
    if (recording) sameIsrc++;
    if (play && recording) verified++;
  }
  return { storefront, tracks: rows.length, uniqueIds: ids.length, present, playable, sameIsrc, verified };
}

async function evaluate(options, playlist, report) {
  const started = performance.now();
  const workers = Number(options.workers);
  const usage = emptyUsage();
  const cooperation = cooperationStats();
  let fatal = false;
  let zeroRequestDecisions = 0;
  let modelCallMs = 0;
  let apple;
  try {
    let session, accountStore;
    if (
      options["verify-store"] ||
      !report ||
      (options.agent && report.results.some((row) => row.status !== "matched"))
    ) {
      stage = "Apple Music account check";
      apple = await createAppleApiSession({
        requestTimeoutMs: prefs.appleRequestTimeoutMs,
        minRequestIntervalMs: prefs.appleRequestIntervalMs,
        maxAttempts: prefs.appleMaxAttempts,
        baseRetryDelayMs: prefs.appleRetryBaseDelayMs,
        randomPauseEnabled: prefs.appleRandomPauseEnabled,
        randomPauseMinMs: prefs.appleRandomPauseMinMs,
        randomPauseMaxMs: prefs.appleRandomPauseMaxMs
      });
      accountStore = await apple.getStorefront();
      if (!/^[a-z]{2}$/.test(accountStore)) throw new Error();
      // Lend only catalog operations. The matcher closes its handle before the agent phase.
      session = {
        search: apple.search.bind(apple),
        searchPage: apple.searchPage.bind(apple),
        songsByIsrc: apple.songsByIsrc.bind(apple),
        getStorefront: async () => accountStore,
        getStats: () => apple.getStats(),
        close: async () => {}
      };
    }
    stage = "ordinary matching";
    const matchStart = performance.now();
    report ??= await matchAppleMusic(playlist, prefs, undefined, {
      sessionFactory: async () => session,
      logger: () => {}
    });
    const ordinaryMs = options.report ? null : elapsed(matchStart);
    const results = report.results;
    const ordinary = counts(results, "status");
    const ordinarySearches = results.every((row) => row.retrieval?.queries)
      ? results.reduce((n, row) => n + row.retrieval.queries.length, 0)
      : null;
    const pending = results.flatMap((row, index) => (row.status === "matched" ? [] : [index]));
    const agentStart = performance.now();
    if (options.agent && pending.length) {
      stage = "agent evaluation";
      const shared = {
        runId: "playlist-eval",
        settings,
        prefs,
        session,
        accountStore,
        aliases: await loadArtistAliasCatalogSnapshot(true),
        cache: new Map(),
        signal: new AbortController().signal,
        trace: async (entry) => {
          cooperation.observe(entry);
          if (entry.event === "response" || entry.event === "transport_error") modelCallMs += entry.durationMs;
        }
      };
      shared.batch = await prepareAgentBatch(
        pending.map((index) => results[index]),
        shared.aliases,
        shared.signal
      );
      const queue = pending.values();
      async function worker() {
        for (const index of queue) {
          if (fatal) break;
          const execution = await runAgentTrack({ ...shared, original: results[index] });
          results[index] = execution.result;
          addUsage(usage, execution.usage);
          if (execution.usage.requests === 0 && execution.result.agentAttempt?.outcome) zeroRequestDecisions++;
          fatal ||= execution.fatal;
        }
      }
      await Promise.all(Array.from({ length: workers }, worker));
    }
    const agentMs = options.agent ? elapsed(agentStart) : null;
    const attempts = options.agent ? results.map((row) => row.agentAttempt).filter(Boolean) : [];
    stage = "account storefront verification";
    const storeStart = performance.now();
    const storeCheck = options["verify-store"] ? await verifyStore(results, apple, accountStore) : undefined;
    return {
      report,
      metrics: {
        tracks: results.length,
        ordinary: options.report && !options.agent && results.some((r) => r.agentAttempt) ? undefined : ordinary,
        ordinarySearches,
        storeCheck,
        unresolved: pending.length,
        agent: {
          enabled: !!options.agent,
          provider: settings.provider,
          model: settings.model,
          promptVersion: PROMPT_VERSION,
          prefixHash: PREFIX_HASH,
          workers,
          fatal,
          processed: attempts.length,
          zeroRequestDecisions,
          cooperation: options.agent
            ? {
                ...cooperation.stats,
                verdicts: counts(
                  attempts.flatMap((a) => (a.review ? [a.review] : [])),
                  "verdict"
                )
              }
            : undefined,
          modelCallMs,
          statuses: counts(attempts, "status"),
          noMatchScopes: counts(
            attempts.flatMap((a) => (a.absence ? [a.absence] : [])),
            "scope"
          ),
          outcomes: counts(
            attempts.filter((a) => a.outcome),
            "outcome"
          ),
          usage
        },
        final: counts(results, "status"),
        apple: apple?.getStats() ?? { requestCount: 0, retryCount: 0 },
        timingMs: {
          ordinary: ordinaryMs,
          agent: agentMs,
          verifyStore: storeCheck ? elapsed(storeStart) : null,
          total: elapsed(started)
        }
      }
    };
  } finally {
    await apple?.close();
  }
}

async function main() {
  const path = { type: "string" };
  const { values: options } = parseArgs({
    options: {
      playlist: path,
      report: path,
      out: path,
      agent: { type: "boolean" },
      codex: { type: "boolean" },
      "verify-store": { type: "boolean" },
      workers: { type: "string", default: "1" }
    }
  });
  if (!options.playlist || options.report === "" || options.out === "" || !["1", "2"].includes(options.workers))
    throw new Error();
  // Never pass API keys to Chromium or opt an old --agent invocation into subscription use.
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  if (options.agent !== options.codex) {
    stage = "use --agent --codex together with the local ChatGPT login";
    throw new Error();
  }
  stage = "normalized playlist input";
  const playlist = await readJson(options.playlist);
  if (
    !["qq", "netease", "apple"].includes(playlist.provider) ||
    !Array.isArray(playlist.tracks) ||
    !playlist.tracks.every(
      (t) =>
        typeof t.originalName === "string" &&
        Array.isArray(t.artists) &&
        t.artists.every((a) => typeof a === "string") &&
        t.source?.provider === playlist.provider
    )
  )
    throw new Error();
  stage = "ordinary report input (expected same playlist and ordered tracks)";
  const report = options.report && (await readJson(options.report));
  if (options.report) validateReport(report, playlist, options["verify-store"] && !options.agent);
  stage = "private output (requires a new file)";
  const output = options.out && (await open(options.out, "wx", 0o600));
  try {
    const result = await evaluate(options, playlist, report);
    stage = "private report write";
    if (output) await output.writeFile(JSON.stringify(result.report));
    return result.metrics;
  } finally {
    await output?.close();
  }
}

// The Apple API retains a process-wide Chromium instance. Flush before exiting this CLI.
try {
  const metrics = await main();
  const incomplete =
    metrics.agent.enabled &&
    (metrics.agent.fatal || (metrics.agent.statuses.completed !== metrics.unresolved && metrics.unresolved > 0));
  process.stdout.write(`${JSON.stringify(metrics)}\n`, () =>
    process.exit(
      incomplete ||
        metrics.final.request_failed ||
        (metrics.storeCheck && metrics.storeCheck.verified !== metrics.storeCheck.tracks)
        ? 1
        : 0
    )
  );
} catch {
  process.stderr.write(`Evaluation failed: ${stage}\n`, () => process.exit(1));
}
