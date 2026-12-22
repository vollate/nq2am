import assert from "node:assert/strict";
import test from "node:test";
import { assessCandidate } from "../server/agent/assessment.js";
import { runAgentTrack, type TrackExecution } from "../server/agent/runner.js";
import type { AppleSearchPage, AppleSong } from "../src/apple/api.js";
import { emptyArtistAliasSnapshot } from "../src/apple/artistAliasIndex.js";
import { type AppleCandidate, type AppleMatchResult, DEFAULT_MATCH_PREFERENCES } from "../src/types.js";

const track = {
  originalName: "夜の音",
  artists: ["奏者"],
  albumName: "季節",
  durationMs: 180000,
  source: { provider: "netease" as const, raw: {} }
};
const native: AppleCandidate = {
  id: "native",
  name: track.originalName,
  artistName: track.artists[0],
  albumName: track.albumName,
  durationMs: track.durationMs,
  storefront: "jp",
  isrc: "JPABC2300001",
  score: 0.8
};
const song = (c: AppleCandidate): AppleSong => ({
  id: c.id,
  type: "songs",
  attributes: {
    name: c.name,
    artistName: c.artistName,
    albumName: c.albumName ?? "",
    durationInMillis: c.durationMs,
    isrc: c.isrc
  }
});
const empty: AppleSearchPage = { songs: [], total: 0, hasMore: false, nextOffset: null };
const page = (c: AppleCandidate): AppleSearchPage => ({ ...empty, songs: [song(c)], total: 1 });
const term = "夜の音 奏者";
const original = (): AppleMatchResult => ({
  track,
  status: "not_found",
  candidates: [],
  retrieval: {
    outcome: "success",
    earlyStopped: false,
    uniqueCandidateCount: 0,
    queryBudget: 2,
    cacheHits: 0,
    queries: ["jp", "tr"].map((storefront, i) => ({
      queryId: `q${i + 1}`,
      variant: "original_primary_artist",
      term,
      storefront,
      required: i === 0,
      status: "success",
      candidateCount: 0
    }))
  }
});
const uncertain = { outcome: "uncertain", reason: "Not enough evidence", evidence: [] };
const matched = {
  outcome: "matched",
  candidateKey: "candidate-1",
  reason: "Recording supported",
  evidence: ["candidate-1"]
};
const call = (name: string, args: unknown, id: string) => ({
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
  id
});
const finish = (args: unknown) => [call("complete_match", args, "finish")];
function fixture(replies = [finish(uncertain)]) {
  const requests: string[] = [];
  const bodies: Array<{ messages: Array<{ content: string }> }> = [];
  const events: unknown[] = [];
  const input: TrackExecution = {
    runId: "review",
    original: original(),
    prefs: DEFAULT_MATCH_PREFERENCES,
    accountStore: "tr",
    aliases: emptyArtistAliasSnapshot(),
    cache: new Map(),
    signal: new AbortController().signal,
    settings: { model: "offline", baseUrl: "http://localhost:9999/v1" },
    trace: async (event) => {
      events.push(event);
    },
    session: {
      getStorefront: async () => "tr",
      getStats: () => ({ requestCount: 0, retryCount: 0 }),
      close: async () => {},
      createPlaylist: async () => assert.fail("read only"),
      search: async () => assert.fail("native pagination required"),
      songsByIsrc: async () => [],
      searchPage: async (q, store) => {
        requests.push(`${store}:${q}`);
        return empty;
      }
    },
    transport: async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [{ message: { role: "assistant", tool_calls: replies.shift() }, finish_reason: "tool_calls" }]
      });
    }
  };
  return { input, bodies, events, requests };
}

for (const incompatible of [false, true])
  test(`confirmed JP and account ${incompatible ? "conflicts" : "misses"} produce scoped no_match without paid requests`, async () => {
    const f = fixture();
    if (incompatible)
      f.input.session.searchPage = async (q, store) => {
        f.requests.push(`${store}:${q}`);
        return page({ ...native, name: "夜の音 (Live)" });
      };
    const { result, usage } = await runAgentTrack(f.input);
    assert.deepEqual(f.requests, [`jp:${term}`, `tr:${term}`]);
    assert.equal(result.agentAttempt?.outcome, "no_match");
    assert.match(result.agentAttempt?.reason ?? "", /JP \/ TR/);
    assert.deepEqual(result.agentAttempt?.absence, { scope: "catalog", storefronts: ["jp", "tr"] });
    assert.deepEqual(result.agentAttempt?.evidence, ["catalog-jp", "catalog-tr"]);
    assert.equal(usage.requests, 0);
    assert.equal(f.bodies.length, 0);
    assert.deepEqual(result.candidates, []);
    assert.ok(f.events.some((e) => (e as { event: string }).event === "retrieval_decision"));
  });
test("a viable account hit after an empty JP page is shown to the model and can be selected", async () => {
  const f = fixture([finish(matched)]);
  f.input.session.searchPage = async (_, s) => (s === "jp" ? empty : page({ ...native, id: "local" }));
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.appleMusicId, "local");
  const data = JSON.parse(f.bodies[0].messages[1].content);
  assert.equal(data.runtime.explorationQueriesRemaining, 13);
  assert.equal(data.checkedSearches[1].candidates[0].candidateKey, "candidate-1");
});
test("unknown or unfinished pages never automatically convert uncertainty to absence", async () => {
  for (const hasMore of [true, null]) {
    const f = fixture();
    f.input.session.searchPage = async (_, s) =>
      s === "jp" ? { ...empty, hasMore, total: null, nextOffset: hasMore ? 10 : null } : empty;
    const { result } = await runAgentTrack(f.input);
    assert.equal(result.agentAttempt?.outcome, "uncertain");
    assert.equal(f.bodies.length, 1);
  }
});
test("a model cannot assert absence on unknown, incomplete, unrelated or one-store results", async () => {
  for (const hasMore of [true, null]) {
    const f = fixture([finish({ ...uncertain, outcome: "no_match", evidence: ["catalog-jp"] })]);
    f.input.session.searchPage = async (_, s) =>
      s === "jp" ? { ...empty, hasMore, total: null, nextOffset: hasMore ? 10 : null } : empty;
    const result = await runAgentTrack(f.input);
    assert.equal(result.result.agentAttempt?.outcome, "uncertain");
    const body = JSON.parse(f.bodies[0].messages[1].content);
    assert.equal(body.checkedScope, undefined);
    assert.ok(body.suggestedSearches.length);
  }
  for (const [query, stores] of [
    ["wrong", ["jp", "tr"]],
    [term, ["jp"]]
  ] as const) {
    const f = fixture([
      stores.map((storefront) => call("search_apple_music", { term: query, storefront, limit: 10 }, storefront)),
      finish({ ...uncertain, outcome: "no_match", evidence: ["jp"] })
    ]);
    delete f.input.original.retrieval;
    assert.equal((await runAgentTrack(f.input)).result.agentAttempt?.outcome, "uncertain");
  }
});

test("a complete native continuation supports absence, but a candidate on it prevents automatic rejection", async () => {
  for (const hit of [true, false]) {
    const f = fixture();
    const offsets: number[] = [];
    f.input.session.searchPage = async (_, s, offset) => {
      if (s === "tr") return empty;
      offsets.push(offset);
      if (offset) return hit ? { ...page(native), total: 11 } : { ...empty, total: 10 };
      return {
        songs: Array.from({ length: 10 }, (_, i) => song({ ...native, id: String(i), durationMs: 10000 })),
        hasMore: true,
        total: null,
        nextOffset: 10
      };
    };
    const { result, usage } = await runAgentTrack(f.input);
    assert.deepEqual(offsets, [0, 10]);
    assert.equal(result.agentAttempt?.outcome, hit ? "uncertain" : "no_match");
    assert.equal(usage.requests, hit ? 1 : 0);
    if (!hit) assert.deepEqual(result.agentAttempt?.evidence, ["catalog-jp", "catalog-jp-next", "catalog-tr"]);
  }
});

test("changed fresh candidate metadata invalidates a stale assessment of the same store and ID", async () => {
  const f = fixture([finish(matched)]);
  f.input.original.candidates = [{ ...native, durationMs: 76000 }];
  f.input.session.searchPage = async () => page(native);
  f.input.session.songsByIsrc = async () => [song(native)];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.appleMusicId, native.id);
  assert.equal(result.candidates?.[0].durationMs, native.durationMs);
  assert.equal(f.input.original.candidates[0].durationMs, 76000);
});

test("saturated search can establish a narrower release miss only after complete release checks", async () => {
  for (const state of ["blocked", "partial", "hit"]) {
    const f = fixture();
    for (const q of f.input.original.retrieval?.queries ?? []) q.candidateCount = 15;
    f.input.session.searchPage = async (q, store) => {
      if (q === term)
        return {
          songs: Array.from({ length: 10 }, (_, i) => song({ ...native, id: String(i), durationMs: 50000 })),
          hasMore: true,
          total: null,
          nextOffset: 10
        };
      assert.equal(q, `${term} 季節`);
      if (store === "tr" && state === "hit") return page(native);
      if (store === "jp" && state === "partial") return { ...empty, hasMore: null, total: null };
      return empty;
    };
    const { result, usage } = await runAgentTrack(f.input);
    assert.equal(result.agentAttempt?.outcome, state === "blocked" ? "no_match" : "uncertain");
    if (state === "blocked") {
      assert.equal(usage.requests, 0);
      assert.match(result.agentAttempt?.reason ?? "", /release searches/);
      assert.equal(result.agentAttempt?.absence?.scope, "release");
      assert.deepEqual(result.agentAttempt?.evidence, [
        "catalog-jp",
        "catalog-jp-album",
        "catalog-tr",
        "catalog-tr-album"
      ]);
    }
  }
});

test("catalog failures, cancellation and missing evidence do not become negative matches", async () => {
  const fail = fixture();
  fail.input.session.searchPage = async (_, s) => {
    if (s === "tr") throw Error("upstream failed");
    return empty;
  };
  const failed = await runAgentTrack(fail.input);
  assert.equal(failed.result.agentAttempt?.status, "failed");
  assert.equal(failed.result.agentAttempt?.outcome, undefined);
  const cancel = fixture();
  const controller = new AbortController();
  cancel.input.signal = controller.signal;
  cancel.input.trace = async (e) => {
    if ((e as { event: string }).event === "catalog_review") controller.abort();
  };
  assert.equal((await runAgentTrack(cancel.input)).result.agentAttempt?.status, "cancelled");
  assert.equal(cancel.requests.length, 1);
  const partial = fixture();
  if (partial.input.original.retrieval) partial.input.original.retrieval.queries[1].status = "failed";
  assert.equal((await runAgentTrack(partial.input)).result.agentAttempt?.outcome, "uncertain");
  assert.equal(partial.requests.length, 0);
});
test("only completed searches of the source in both allowed stores can resolve a vague model reply", async () => {
  for (const [stores, query, expected] of [
    [["jp", "tr"], term, "no_match"],
    [["jp"], term, "uncertain"],
    [["jp", "tr"], "unrelated", "uncertain"]
  ] as const) {
    const f = fixture([
      stores.map((storefront) => call("search_apple_music", { term: query, storefront, limit: 10 }, storefront)),
      finish(uncertain)
    ]);
    delete f.input.original.retrieval;
    const result = await runAgentTrack(f.input);
    assert.equal(result.result.agentAttempt?.outcome, expected);
    assert.equal(f.bodies.length, 2);
  }
});
test("native opt-out only checks the account and a plausible hidden credit prevents false absence", async () => {
  const f = fixture();
  f.input.prefs = { ...f.input.prefs, nativeSearch: false };
  assert.equal((await runAgentTrack(f.input)).result.agentAttempt?.outcome, "no_match");
  assert.deepEqual(f.requests, [`tr:${term}`]);
  const hidden = fixture([finish({ ...uncertain, outcome: "no_match" })]);
  hidden.input.original.candidates = [
    ...Array.from({ length: 5 }, (_, i) => ({ ...native, id: String(i), durationMs: 90000 })),
    { ...native, artistName: "別名" }
  ];
  const result = await runAgentTrack(hidden.input);
  assert.equal(hidden.requests.length, 0);
  assert.equal(result.result.agentAttempt?.outcome, "uncertain");
  assert.equal(result.result.appleMusicId, undefined);
});
test("exact title and subsecond duration on another release protect a disputed credit, not a conflicting version", async () => {
  for (const live of [false, true]) {
    const f = fixture([
      ["jp", "tr"].map((storefront) => call("search_apple_music", { term, storefront, limit: 10 }, storefront)),
      finish({ ...uncertain, outcome: "no_match", evidence: ["jp", "tr"] })
    ]);
    delete f.input.original.retrieval;
    f.input.original.candidates = [
      {
        ...native,
        name: live ? `${track.originalName} (Live)` : track.originalName,
        artistName: "別の署名",
        albumName: "On the road",
        durationMs: track.durationMs + 500
      }
    ];
    const { result } = await runAgentTrack(f.input);
    assert.equal(result.agentAttempt?.outcome, live ? "no_match" : "uncertain");
    assert.equal(!!result.agentAttempt?.absence, live);
    assert.equal(result.appleMusicId, undefined);
  }
});
test("unavailable recording requires a second successful account check and is never inferred from an error", async () => {
  for (const state of ["empty", "restored", "error"]) {
    const f = fixture([finish(matched)]);
    f.input.original.candidates = [native];
    f.input.original.unavailableRecording = { storefront: "tr", isrc: "JPABC2300001" };
    f.input.cache.set(JSON.stringify(["isrc", "tr", native.isrc]), []);
    let n = 0;
    f.input.session.songsByIsrc = async () => {
      n++;
      if (state === "error") throw Error("unavailable");
      return state === "empty" ? [] : [song(native)];
    };
    const { result } = await runAgentTrack(f.input);
    assert.equal(n, 1);
    assert.equal(
      result.agentAttempt?.outcome,
      state === "empty" ? "no_match" : state === "restored" ? "matched" : undefined
    );
    if (state === "empty")
      assert.deepEqual(result.agentAttempt?.absence, { scope: "storefront_isrc", storefronts: ["tr"] });
    if (state === "restored") assert.equal(result.unavailableRecording, undefined);
    if (state === "error") assert.equal(result.agentAttempt?.status, "failed");
  }
});
test("Japanese → localized availability requires the same Apple ID, ISRC, duration and compatible version", async () => {
  const local = { ...native, name: "Night Music", artistName: "Kanade" };
  for (const overrides of [
    {},
    { id: "different" },
    { isrc: "JPABC2300002" },
    { durationMs: 180001 },
    { name: "Night Music (Live)" }
  ]) {
    const f = fixture([finish(matched)]);
    f.input.original.candidates = [native];
    f.input.session.songsByIsrc = async () => [song({ ...local, ...overrides })];
    const { result } = await runAgentTrack(f.input);
    if (!Object.keys(overrides).length) {
      assert.equal(result.agentAttempt?.assessment?.mappingBasis, "localized_catalog_id");
      assert.equal(result.appleMusicId, native.id);
    } else {
      assert.equal(result.agentAttempt?.outcome, "uncertain");
      assert.equal(result.appleMusicId, undefined);
    }
  }
});
test("the report links to the verified account song rather than a foreign or missing URL", async () => {
  const f = fixture([finish(matched)]);
  f.input.original.candidates = [{ ...native, id: "21", url: "https://music.apple.com/jp/song/21" }];
  f.input.session.songsByIsrc = async () => [song({ ...native, id: "22" })];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.selectedId, "21");
  assert.equal(result.appleMusicUrl, "https://music.apple.com/tr/song/22");
  assert.equal(result.candidates?.[0].url, "https://music.apple.com/jp/song/21");
});

test("localized main title can retain Japanese credits, but cannot replace a guest even on the same Apple ID", async () => {
  for (const singer of ["鏡音リン", "Hatsune Miku", "初音ミク"]) {
    const f = fixture([finish(matched)]);
    f.input.original.track = { ...track, artists: ["奏者", "鏡音リン"] };
    f.input.original.candidates = [{ ...native, name: "夜の音 (feat. 鏡音リン)" }];
    f.input.session.songsByIsrc = async () => [
      song({ ...native, name: `Night Music (feat. ${singer})`, artistName: "Kanade" })
    ];
    const { result } = await runAgentTrack(f.input);
    assert.equal(result.agentAttempt?.outcome, singer === "鏡音リン" ? "matched" : "uncertain");
    if (singer === "鏡音リン") assert.equal(result.candidates?.[0].addableStorefront, "tr");
  }
});

test("a localized title cannot disguise a different reviewed principal even when Apple IDs and ISRC match", async () => {
  const f = fixture([finish(matched)]);
  f.input.original.track = { ...track, artists: ["鏡音リン"] };
  f.input.original.candidates = [{ ...native, artistName: "鏡音リン" }];
  f.input.session.songsByIsrc = async () => [song({ ...native, name: "Night Music", artistName: "Hatsune Miku" })];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.agentAttempt?.outcome, "uncertain");
  assert.equal(result.appleMusicId, undefined);
});

test("a tool id cannot expose an unseen candidate by masquerading as its key", async () => {
  const f = fixture([
    [call("lookup_artist_aliases", { names: ["奏者"] }, "candidate-6")],
    finish({ ...matched, candidateKey: "candidate-6", evidence: ["candidate-6"] })
  ]);
  f.input.original.candidates = Array.from({ length: 6 }, (_, index) => ({ ...native, id: String(index) }));
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.agentAttempt?.status, "failed");
  assert.match(result.agentAttempt?.error ?? "", /candidate namespace/);
  assert.equal(result.appleMusicId, undefined);
});

test("a documented vocalist-to-circle credit can recover the account release, not justify a negative", async () => {
  const source = { ...track, originalName: "ある夕暮れの物语", albumName: "Limited Dimension", artists: ["柿チョコ"] };
  const local = {
    ...native,
    storefront: "tr",
    artistName: "EastNewSound",
    name: "Aruyuugurenomonogatari",
    albumName: source.albumName
  };
  const f = fixture([finish(matched)]);
  f.input.original.track = source;
  f.input.session.searchPage = async (term, store) => {
    assert.equal(term, "Limited Dimension EastNewSound");
    assert.equal(store, "tr");
    return page(local);
  };
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.appleMusicId, local.id);
  const assessment = result.agentAttempt?.assessment;
  assert.equal(assessment?.title.normalizedEqual, false);
  assert.equal(assessment?.artistIdentity.pairs[0].basis, "reviewed_release");
  const context = JSON.parse(f.bodies[0].messages[1].content);
  assert.equal(context.reviewedLocalRelease.candidateKey, "candidate-1");
  assert.deepEqual(context.reviewedLocalRelease.credits, [["柿チョコ", "EastNewSound"]]);
  for (const other of [
    { name: "Other" },
    { name: "Aruyuugurenomonogatari (Live)" },
    { name: "Aruyuugurenomonogatari (feat. Somebody)" },
    { artistName: "Another Circle" },
    { albumName: "Unrelated" },
    { durationMs: source.durationMs + 751 },
    { durationMs: undefined }
  ]) {
    const a = assessCandidate(source, { ...local, ...other }, emptyArtistAliasSnapshot(), "tr");
    assert.equal(a.artistIdentity.status, "unknown");
    assert.equal(a.artistIdentity.releaseCredit, undefined);
  }
  for (const other of [
    { ...source, artists: [...source.artists, "Another singer"] },
    { ...source, originalName: `${source.originalName} (Live)` }
  ]) {
    const a = assessCandidate(
      other,
      { ...local, name: other.originalName.endsWith("(Live)") ? `${local.name} (Live)` : local.name },
      emptyArtistAliasSnapshot(),
      "tr"
    );
    assert.equal(a.artistIdentity.releaseCredit, undefined);
  }
  const g = fixture([finish({ ...uncertain, outcome: "no_match", evidence: ["credit-tr"] })]);
  g.input.original.track = source;
  g.input.session.searchPage = async (q) => (q.includes("EastNewSound") ? empty : { ...empty, hasMore: null });
  assert.equal((await runAgentTrack(g.input)).result.agentAttempt?.outcome, "uncertain");
});

test("official track order can link a translated song to its billed circle without linking unrelated singers", () => {
  const source = { ...track, originalName: "角砂糖", albumName: "Infect Paranoia", artists: ["花咲あんな"] };
  const candidate = {
    ...native,
    artistName: "EastNewSound",
    name: "Cube Sugar",
    albumName: source.albumName,
    durationMs: track.durationMs - 2
  };
  const aliases = emptyArtistAliasSnapshot();
  const assessment = assessCandidate(source, candidate, aliases, "tr");
  assert.equal(assessment.title.normalizedEqual, false);
  assert.equal(assessment.artistIdentity.status, "supported");
  assert.equal(assessment.artistIdentity.releaseCredit?.source, "https://e-ns.net/ens-0033/");
  assert.equal(
    assessCandidate({ ...source, artists: ["紫咲ほたる"] }, candidate, aliases, "tr").artistIdentity.status,
    "unknown"
  );
  assert.equal(
    assessCandidate(source, { ...candidate, name: "Error Message" }, aliases, "tr").artistIdentity.status,
    "unknown"
  );
});

test("a release-specific guest credit cannot establish a universal alias", () => {
  const source = {
    ...track,
    originalName: "Forest (feat. Shion)",
    albumName: "Forest (feat. Shion)",
    artists: ["Kirara Magic", "Shion"]
  };
  const local = {
    ...native,
    name: "Forest (feat. Shion Lee)",
    artistName: "Kirara Magic",
    albumName: "Forest - Single (feat. Shion Lee) - Single"
  };
  const check = (s = source, c = local) => assessCandidate(s, c, emptyArtistAliasSnapshot(), "tr");
  assert.deepEqual(check().blockers, []);
  for (const a of [
    check({ ...source, albumName: "Other" }),
    check({ ...source, artists: ["Other", "Shion"] }, { ...local, artistName: "Other" }),
    check(source, { ...local, name: "Forest (feat. Shion Other)" }),
    check({ ...source, originalName: "Other (feat. Shion)" }, { ...local, name: "Other (feat. Shion Lee)" })
  ])
    assert.ok(a.blockers.includes("featured_artist_unconfirmed"));
});

test("a named cover project supports the matching cover and its localized account entry only", async () => {
  const request = { ...track, albumName: "シン・カバー 2024" };
  const cover = { ...native, name: "夜の音 (Cover)", albumName: `${request.albumName} - Single` };
  const check = (candidate: AppleCandidate) => assessCandidate(request, candidate, emptyArtistAliasSnapshot(), "tr");
  assert.equal(check(cover).versionBasis, "cover_release");
  for (const other of [
    { ...cover, albumName: "Another Cover Album" },
    { ...cover, artistName: "別人" },
    { ...cover, name: "別の曲 (Cover)" },
    { ...cover, name: "夜の音 (Cover) (Live)" },
    { ...cover, durationMs: track.durationMs + 1 }
  ]) {
    assert.equal(check(other).versionBasis, undefined);
    assert.ok(check(other).blockers.includes("recording_version_conflict"));
  }
  for (const wrongVersion of [false, true]) {
    const f = fixture([finish(matched)]);
    f.input.original.track = request;
    f.input.original.candidates = [cover];
    f.input.session.songsByIsrc = async () => [
      song({ ...cover, name: wrongVersion ? "Night Music" : "Night Music (Cover)", albumName: "New Cover" })
    ];
    const { result } = await runAgentTrack(f.input);
    assert.equal(result.agentAttempt?.outcome, wrongVersion ? "uncertain" : "matched");
    assert.equal(result.appleMusicId, wrongVersion ? undefined : native.id);
  }
});

test("a sibling's exact album page protects a plausible translation but cannot provide instant identity", async () => {
  const f = fixture([finish({ ...uncertain, outcome: "no_match", evidence: ["catalog-jp", "catalog-tr"] })]);
  f.input.cache.set(
    JSON.stringify(["search-page", "tr", track.albumName, 0, 10]),
    page({ ...native, artistName: "Unverified circle", name: "Night Music", durationMs: track.durationMs - 10 })
  );
  const { result } = await runAgentTrack(f.input);
  assert.deepEqual(f.requests, [`jp:${term}`, `tr:${term}`]);
  assert.equal(result.agentAttempt?.outcome, "uncertain");
  assert.equal(result.appleMusicId, undefined);
  const context = JSON.parse(f.bodies[0].messages[1].content);
  assert.equal(context.checkedSearches[0].query.term, track.albumName);
  assert.equal(context.checkedSearches[0].candidates[0].assessment.artistIdentity, "unknown");
  assert.equal(context.runtime.explorationQueriesRemaining, 12);
});

test("a matching release and sub-second duration protect translated group credits even after two empty searches", async () => {
  const f = fixture([
    ["jp", "tr"].map((storefront) => call("search_apple_music", { term, storefront, limit: 10 }, storefront)),
    finish({ ...uncertain, outcome: "no_match", evidence: ["jp", "tr"] })
  ]);
  delete f.input.original.retrieval;
  f.input.original.candidates = [
    { ...native, name: "Night Music", artistName: "Collective", durationMs: track.durationMs - 10 }
  ];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.agentAttempt?.outcome, "uncertain");
  assert.equal(result.agentAttempt?.assessment?.artistIdentity.status, "unknown");
  assert.equal(result.appleMusicId, undefined);
});

test("an unmarked standalone cut cannot resolve a continuous mix by matching title, singer and duration", async () => {
  const f = fixture([finish(matched)]);
  f.input.original.track = { ...track, albumName: "音楽 NONSTOP MIX COLLECTION" };
  f.input.original.candidates = [{ ...native, storefront: "tr" }];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.agentAttempt?.outcome, "uncertain");
  assert.ok(result.agentAttempt?.assessment?.blockers.includes("continuous_mix_unconfirmed"));
  assert.equal(result.appleMusicId, undefined);
});

test("Japanese collaborations require every artist, and a shared producer is not the same vocalist", () => {
  const check = (artists: string[], artistName: string, name = native.name, originalName = track.originalName) =>
    assessCandidate(
      { ...track, artists, originalName },
      { ...native, artistName, name },
      emptyArtistAliasSnapshot(),
      "tr"
    );
  for (const join of ["×", " vs. "]) {
    assert.deepEqual(check(["A", "B"], `A${join}B`).blockers, []);
    assert.ok(check(["A"], `A${join}B`).blockers.includes("artist_identity_unknown"));
  }
  assert.deepEqual(check(["作曲者", "鏡音リン"], "作曲者", "夜の音 (feat. Kagamine Rin)").blockers, []);
  assert.ok(
    check(["作曲者", "鏡音リン"], "作曲者", "夜の音 (feat. 初音ミク)").blockers.includes("featured_artist_unconfirmed")
  );
  assert.ok(
    check(["作曲者"], "鏡音リン", "夜の音", "夜の音 (feat. 鏡音リン)").blockers.includes("artist_identity_unknown")
  );
});
