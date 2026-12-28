// Explicitly opt in to ChatGPT subscription usage. Only synthetic metadata leaves this process.
import { addUsage, emptyUsage } from "../server/agent/llm.ts";
import { PREFIX_HASH, PROMPT_VERSION } from "../server/agent/protocol.ts";
import { runAgentTrack } from "../server/agent/runner.ts";
import { codexSettings } from "../server/agent/settings.ts";
import { emptyArtistAliasSnapshot } from "../src/apple/artistAliasIndex.ts";
import { DEFAULT_MATCH_PREFERENCES } from "../src/types.ts";

if (process.argv.length !== 3 || process.argv[2] !== "--codex")
  throw new Error("Use ChatGPT login: pnpm exec tsx scripts/agent-eval.mjs --codex");
const settings = codexSettings();
const exact = {
  id: "target",
  name: "Glass River",
  artistName: "Lina Vale",
  durationMs: 187000,
  storefront: "us",
  score: 0.3
};
const live = { ...exact, name: "Glass River (Live)", id: "live" };
const cover = { ...exact, artistName: "Jun Stone", id: "cover" };
const jp = { ...exact, name: "空の標本", artistName: "初音ミク" };
const jpLive = { ...jp, name: `${jp.name} (Live)`, id: "jp-live" };
const japanese = (track, storefront) => ({
  outcome: "success",
  earlyStopped: false,
  queryBudget: 2,
  uniqueCandidateCount: 1,
  cacheHits: 0,
  queries: ["jp", storefront].map((store, i) => ({
    queryId: `q${i + 1}`,
    term: `${track.name} ${track.artistName}`,
    storefront: store,
    variant: "original_primary_artist",
    status: "success",
    required: i === 0,
    candidateCount: 1
  }))
});
const cases = [
  ["direct", [cover, exact], [], true],
  ["deep-page", [...Array.from({ length: 26 }, (_, i) => ({ ...live, id: String(i) })), exact], [], true],
  ["search", [live], [exact], true],
  ["negative", [live, cover], [cover], false],
  ["duration", [{ ...exact, id: "long", durationMs: 240000 }, exact], [], true],
  ["empty", [], [], false],
  ["jp-alias", [jpLive, { ...jp, artistName: "Hatsune Miku" }], [], true, jp],
  ["jp-version", [jpLive], [jpLive], false, jp, { retrieval: japanese(jp, "us") }],
  ["jp-incomplete", [jpLive], [], false, jp, { retrieval: japanese(jp, "us") }, "uncertain"],
  [
    "jp-store",
    [{ ...jp, storefront: "jp", isrc: "JPABC2300001" }],
    [],
    false,
    jp,
    { status: "not_found", unavailableRecording: { storefront: "us", isrc: "JPABC2300001" } }
  ]
];
let passed = 0;
const started = performance.now();
const totalUsage = emptyUsage();
const counts = { correctMatch: 0, wrongMatch: 0, abstained: 0, failed: 0 };
let processed = 0;
console.log(JSON.stringify({ ...settings, promptVersion: PROMPT_VERSION, prefixHash: PREFIX_HASH }));
for (const [name, candidates, catalog, positive, source = exact, extra = {}, negative = "no_match"] of cases) {
  const modelCalls = [];
  const { result, usage, fatal } = await runAgentTrack({
    runId: "eval",
    settings,
    original: {
      status: "ambiguous",
      track: {
        originalName: source.name,
        artists: [source.artistName],
        durationMs: source.durationMs,
        source: { provider: source === jp ? "netease" : "qq", raw: {} }
      },
      candidates,
      ...extra
    },
    prefs: DEFAULT_MATCH_PREFERENCES,
    aliases: emptyArtistAliasSnapshot(),
    accountStore: "us",
    cache: new Map(),
    session: {
      searchPage: async (_term, _store, offset, limit) => ({
        songs: catalog.slice(offset, offset + limit).map(({ id, name, artistName, durationMs }) => ({
          id,
          type: "songs",
          attributes: { name, artistName, durationInMillis: durationMs }
        })),
        total: negative === "uncertain" ? null : catalog.length,
        hasMore: negative === "uncertain" ? null : false,
        nextOffset: null
      }),
      songsByIsrc: async () => []
    },
    signal: new AbortController().signal,
    trace: async ({ event, call, origin }) => {
      if (event === "tool_request" && origin !== "specialist") modelCalls.push(call.function.name);
    }
  });
  const attempt = result.agentAttempt;
  const ok = positive
    ? result.appleMusicId === exact.id
    : !result.appleMusicId &&
      attempt.outcome === negative &&
      (negative !== "no_match" ||
        (attempt.absence?.scope === (name === "jp-store" ? "storefront_isrc" : "catalog") &&
          attempt.evidence?.length > 0));
  passed += Number(ok);
  processed++;
  addUsage(totalUsage, usage);
  if (attempt.status !== "completed") counts.failed++;
  else if (!result.appleMusicId) counts.abstained++;
  else if (ok) counts.correctMatch++;
  else counts.wrongMatch++;
  console.log(
    JSON.stringify({
      name,
      ok,
      status: attempt.status,
      outcome: attempt.outcome,
      selectedId: result.selectedId ?? null,
      appleMusicId: result.appleMusicId ?? null,
      scope: attempt.absence?.scope,
      reason: ok ? undefined : (attempt.error ?? attempt.reason),
      modelCalls,
      usage
    })
  );
  if (fatal) break;
}
console.log(
  JSON.stringify({
    passed,
    ...counts,
    unprocessed: cases.length - processed,
    usage: totalUsage,
    elapsedMs: Math.round(performance.now() - started)
  })
);
console.log(`${passed}/${cases.length}`);
if (passed !== cases.length) process.exitCode = 1;
