// Explicitly opt in to paid requests. Only synthetic metadata leaves this process.
import { runAgentTrack } from "../server/agent/runner.ts";
import { emptyArtistAliasSnapshot } from "../src/apple/artistAliasIndex.ts";
import { DEFAULT_MATCH_PREFERENCES } from "../src/types.ts";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("Set OPENAI_API_KEY and run pnpm exec tsx scripts/agent-eval.mjs");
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
for (const [name, candidates, catalog, positive, source = exact, extra = {}, negative = "no_match"] of cases) {
  const { result, usage, fatal } = await runAgentTrack({
    runId: "eval",
    settings: { baseUrl: "https://api.openai.com/v1", model: "gpt-5.4-nano", apiKey },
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
    trace: async () => {}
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
  console.log(name, ok, attempt.outcome ?? attempt.error, usage.requests, usage.outputTokens);
  if (fatal) break;
}
console.log(`${passed}/${cases.length}`);
if (passed !== cases.length) process.exitCode = 1;
