import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import type { Transport } from "../server/agent/llm.js";
import { runAgentTrack, type TrackExecution } from "../server/agent/runner.js";
import { AgentIOError } from "../server/agent/storage.js";
import { TrackTools } from "../server/agent/tools.js";
import type { AppleApiSession, AppleSong } from "../src/apple/api.js";
import { emptyArtistAliasSnapshot, snapshotFromCatalogFile } from "../src/apple/artistAliasIndex.js";
import { type AppleMatchResult, DEFAULT_MATCH_PREFERENCES } from "../src/types.js";

// Never let transport retry handling swallow assertions made inside mocked providers.
const providerErrors: unknown[] = [];
afterEach(() => {
  const errors = providerErrors.splice(0);
  if (errors.length) throw new AggregateError(errors, "Mock provider assertions failed");
});

// Minimal synthetic reproductions of production failure boundaries, not copies of private logs.
const original = (): AppleMatchResult & { candidates: NonNullable<AppleMatchResult["candidates"]> } => ({
  status: "ambiguous",
  selectedId: "previous",
  track: {
    originalName: "Fixture Song",
    artists: ["Fixture Artist"],
    durationMs: 180000,
    source: { provider: "qq", raw: {} }
  },
  candidates: [
    {
      id: "catalog",
      name: "Fixture Song",
      artistName: "Fixture Artist",
      durationMs: 180000,
      storefront: "us",
      score: 0.1
    }
  ]
});
const song = (id: string, name = "Fixture Song"): AppleSong => ({
  id,
  type: "songs",
  attributes: { name, artistName: "Fixture Artist", albumName: "Fixture Album", durationInMillis: 180000 }
});
const session: AppleApiSession = {
  search: async () => [],
  songsByIsrc: async () => [],
  getStorefront: async () => "us",
  createPlaylist: async () => {
    throw new Error("Forbidden");
  },
  close: async () => {},
  getStats: () => ({ requestCount: 0, retryCount: 0 })
};
const matched = {
  outcome: "matched",
  candidateKey: "candidate-1",
  reason: "Metadata supports this recording",
  evidence: ["candidate-1"]
};
const uncertain = { outcome: "uncertain", reason: "Insufficient evidence", evidence: [] };
function call(name: string, args: unknown, id: string) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}
function response(calls: unknown[], extra = {}) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: "tool_calls",
          message: { role: "assistant", tool_calls: calls, reasoning_content: "Provider-required field", ...extra }
        }
      ],
      usage: { prompt_tokens: 20, completion_tokens: 10 }
    })
  );
}
function fixture(provider: (n: number, body: any) => Response, overrides: Partial<TrackExecution> = {}) {
  const bodies: any[] = [];
  const events: any[] = [];
  const input: TrackExecution = {
    runId: "offline-quality",
    original: original(),
    settings: { baseUrl: "http://localhost:9999/v1", model: "offline" },
    prefs: DEFAULT_MATCH_PREFERENCES,
    accountStore: "us",
    aliases: emptyArtistAliasSnapshot(),
    session,
    cache: new Map(),
    signal: new AbortController().signal,
    trace: async (e) => {
      events.push(structuredClone(e));
    },
    transport: (async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      bodies.push(body);
      try {
        return provider(bodies.length, body);
      } catch (error) {
        providerErrors.push(error);
        throw error;
      }
    }) as Transport,
    ...overrides
  };
  return { input, bodies, events };
}

test("NetEase Japanese search suggestions prefer JP, preserve the account fallback and honor opt-out", async () => {
  for (const nativeSearch of [true, false]) {
    const source = original();
    source.track = {
      originalName: "感電",
      artists: ["米津玄師"],
      source: { provider: "netease", raw: {} }
    };
    source.candidates = [];
    const { input, bodies } = fixture(() => response([call("complete_match", uncertain, "finish")]), {
      original: source,
      accountStore: "tr",
      prefs: { ...DEFAULT_MATCH_PREFERENCES, nativeSearch }
    });
    await runAgentTrack(input);
    const { suggestedSearches } = JSON.parse(bodies[0].messages[1].content);
    const stores = suggestedSearches.map((query: { storefront: string }) => query.storefront);
    assert.deepEqual([...new Set(stores)], nativeSearch ? ["jp", "tr"] : ["tr"]);
    assert.equal(suggestedSearches[0].term, "感電 米津玄師");
  }
});

test("initial context surfaces a supported deep-page recording but not intervening evidence", async () => {
  const source = original();
  const [exact] = source.candidates;
  source.candidates = [
    ...Array.from({ length: 26 }, (_, i) => ({ ...exact, id: String(i), name: "Fixture Song (Live)" })),
    exact
  ];
  const { input, bodies } = fixture(
    () =>
      response([
        call("complete_match", { ...matched, candidateKey: "candidate-27", evidence: ["candidate-27"] }, "finish")
      ]),
    { original: source }
  );
  const { result } = await runAgentTrack(input);
  const data = JSON.parse(bodies[0].messages[1].content);
  assert.equal(data.candidates.length, 5);
  assert.equal(data.additionalCandidate.candidateKey, "candidate-27");
  assert.equal(data.suggestedSearches[0].term, "Fixture Song Fixture Artist");
  assert.equal(result.appleMusicId, exact.id);
  assert.equal(bodies.length, 1);
  const hidden = fixture(
    () => response([call("complete_match", { ...matched, evidence: ["candidate-1", "candidate-26"] }, "invalid")]),
    { original: source }
  );
  await runAgentTrack(hidden.input);
  const feedback = JSON.parse(hidden.bodies[1].messages.at(-1).content);
  assert.ok(!feedback.error.allowedEvidence.includes("candidate-26"));
  assert.ok(feedback.error.allowedEvidence.includes("candidate-27"));
});
function unchanged(result: AppleMatchResult, before: AppleMatchResult) {
  const { agentAttempt, ...rest } = result;
  assert.deepEqual(rest, before);
}
function tools(overrides: Partial<TrackExecution> = {}) {
  const f = fixture(() => response([]), overrides);
  return new TrackTools(
    f.input.original,
    f.input.session,
    f.input.aliases,
    f.input.prefs,
    "us",
    f.input.cache,
    f.input.signal,
    f.input.trace
  );
}

for (const length of [608, 1067, 840, 620, 740]) {
  test(`bounded conclusion repair: ${length}-character reason is reported, not silently truncated`, async () => {
    const f = fixture((n) =>
      response([call("complete_match", n === 1 ? { ...matched, reason: "x".repeat(length) } : matched, `finish-${n}`)])
    );
    const result = await runAgentTrack(f.input);
    assert.equal(result.result.agentAttempt?.outcome, "matched");
    assert.equal(f.bodies.length, 2);
    const feedback = JSON.parse(f.bodies[1].messages.at(-1).content);
    assert.equal(feedback.ok, false);
    assert.ok(feedback.error.issues.some((i: any) => i.path === "reason" && i.actual === length && i.maximum === 600));
    assert.deepEqual(f.bodies[1].messages.slice(0, 2), f.bodies[0].messages);
    assert.equal(f.bodies[1].messages[2].reasoning_content, "Provider-required field");
    assert.equal(f.bodies[1].messages.at(-1).tool_call_id, "finish-1");
    assert.equal(
      f.bodies[1].messages[2].tool_calls[0].function.arguments,
      JSON.stringify({ ...matched, reason: "x".repeat(length) })
    );
    assert.equal(f.events.filter((e) => e.event === "tool_result" && e.error).length, 1);
  });
}
for (const fake of ["USAAA1200001", "lookup_apple_isrc:USAAA1200001@us"]) {
  test(`invalid evidence ${fake} gets copyable real references`, async () => {
    const f = fixture((n) =>
      response([
        call("complete_match", n === 1 ? { ...matched, evidence: ["candidate-1", fake] } : matched, `finish-${n}`)
      ])
    );
    assert.equal((await runAgentTrack(f.input)).result.agentAttempt?.outcome, "matched");
    const feedback = JSON.parse(f.bodies[1].messages.at(-1).content);
    assert.equal(feedback.error.code, "UNKNOWN_EVIDENCE");
    assert.ok(feedback.error.allowedEvidence.includes("candidate-1"));
  });
}
test("uncertain carrying a candidate is corrected without replacing the original", async () => {
  const f = fixture((n) =>
    response([
      call("complete_match", n === 1 ? { ...uncertain, candidateKey: "candidate-1" } : uncertain, `finish-${n}`)
    ])
  );
  const result = await runAgentTrack(f.input);
  assert.equal(result.result.agentAttempt?.outcome, "uncertain");
  unchanged(result.result, f.input.original);
  assert.equal(JSON.parse(f.bodies[1].messages.at(-1).content).error.code, "NON_MATCH_CANDIDATE");
});
test("a second invalid conclusion stops after one correction; no implicit third chance", async () => {
  const f = fixture((n) => response([call("complete_match", { ...matched, reason: "x".repeat(608) }, `finish-${n}`)]));
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 2);
  assert.equal(result.result.agentAttempt?.status, "failed");
  unchanged(result.result, f.input.original);
  assert.equal(f.events.filter((e) => e.event === "tool_result" && e.error).length, 2);
});
test("failed feedback persistence prevents the corrective paid request", async () => {
  let calls = 0;
  const f = fixture(
    (n) => {
      calls++;
      return response([call("complete_match", { ...matched, reason: "x".repeat(608) }, `finish-${n}`)]);
    },
    {
      trace: async (event: any) => {
        if (event.event === "tool_result" && event.error) throw new AgentIOError();
      }
    }
  );
  await assert.rejects(runAgentTrack(f.input), AgentIOError);
  assert.equal(calls, 1);
});
test("query feedback exposes its reference and live budget; slot 16 is reserved for verification", async () => {
  const f = fixture((n, body) => {
    if (n === 1)
      return response(
        Array.from({ length: 17 }, (_, i) => call("get_track_candidates", { offset: 0, limit: 1 }, `query-${i}`))
      );
    const results = body.messages.filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content));
    assert.equal(results.length, 17);
    assert.equal(results.filter((r: any) => r.ok).length, 15);
    assert.equal(results[0].evidenceRef, "query-0");
    assert.equal(results.at(-1).runtime.finishRequired, true);
    assert.equal(results.at(-1).runtime.queriesRemaining, 1);
    return response([call("complete_match", uncertain, "finish")]);
  });
  assert.equal((await runAgentTrack(f.input)).result.agentAttempt?.outcome, "uncertain");
  assert.equal(f.bodies.length, 2);
});
test("model exploration stops with two HTTP slots left, without exceeding eight", async () => {
  const f = fixture((n, body) => {
    if (n === 7) {
      assert.equal(JSON.parse(body.messages.at(-1).content).runtime.finishRequired, true);
      return response([call("complete_match", { ...matched, reason: "x".repeat(608) }, "bad-finish")]);
    }
    if (n === 8) return response([call("complete_match", matched, "fixed-finish")]);
    return response([call("get_track_candidates", { offset: 0, limit: 1 }, `query-${n}`)]);
  });
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 8);
  assert.equal(result.usage.requests, 8);
  assert.equal(result.result.agentAttempt?.outcome, "matched");
});
test("ignoring finishRequired cannot start new catalog queries or exceed eight HTTP requests", async () => {
  let queries = 0;
  const f = fixture(
    (n) => response([call("search_apple_music", { term: `term-${n}`, storefront: "us", limit: 1 }, `q-${n}`)]),
    {
      session: {
        ...session,
        search: async () => {
          queries++;
          return [];
        }
      }
    }
  );
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 8);
  assert.equal(queries, 6);
  assert.equal(result.result.agentAttempt?.status, "failed");
  unchanged(result.result, f.input.original);
});
test("HTTP retries consume the same eight slots; no ninth request for correction", async () => {
  const f = fixture((n) => {
    if (n === 1) return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
    if (n === 8) return response([call("complete_match", { ...matched, reason: "x".repeat(608) }, "bad-last")]);
    return response([call("get_track_candidates", { offset: 0, limit: 1 }, `q-${n}`)]);
  });
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 8);
  assert.equal(result.usage.requests, 8);
  assert.equal(result.result.agentAttempt?.status, "failed");
});
test("a retry that crosses the exploration boundary cannot consume another catalog query", async () => {
  let queries = 0;
  const f = fixture(
    (n) => {
      if (n === 6) return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
      if (n === 8) return response([call("complete_match", uncertain, "finish")]);
      return response([call("search_apple_music", { term: `term-${n}`, storefront: "us", limit: 1 }, `query-${n}`)]);
    },
    {
      session: {
        ...session,
        search: async () => {
          queries++;
          return [];
        }
      }
    }
  );
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 8);
  assert.equal(queries, 5);
  assert.equal(result.result.agentAttempt?.outcome, "uncertain");
});
test("truncated output remains a failure, never executes partial tool arguments", async () => {
  const f = fixture(
    () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "length",
              message: { role: "assistant", tool_calls: [call("complete_match", matched, "partial")] }
            }
          ],
          usage: { completion_tokens: 2048 }
        })
      )
  );
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 1);
  assert.equal(result.result.agentAttempt?.status, "failed");
  assert.equal(
    f.events.some((e) => e.event === "tool_request"),
    false
  );
  unchanged(result.result, f.input.original);
});
for (const variant of ["different_artist", "different_duration", "ambiguous_alias", "unproved_band_relation"]) {
  test(`unsupported recording identity stays uncertain: ${variant}`, async () => {
    const source = original();
    let aliases = emptyArtistAliasSnapshot();
    if (variant === "different_duration") source.candidates[0].durationMs = 60000;
    else source.candidates[0].artistName = "Catalog Band";
    if (variant === "ambiguous_alias")
      aliases = snapshotFromCatalogFile(
        {
          version: 1,
          refreshedAt: "v1",
          sources: [],
          groups: [
            ["fixtureartist", "catalogband"],
            ["fixtureartist", "anotherartist"]
          ]
        },
        true
      );
    const f = fixture(
      () =>
        response([
          call("complete_match", { ...matched, reason: "Possibly a band credit or a compilation duration" }, "finish")
        ]),
      { original: source, aliases }
    );
    const result = await runAgentTrack(f.input);
    assert.equal(result.result.agentAttempt?.outcome, "uncertain");
    unchanged(result.result, source);
    assert.ok((result.result.agentAttempt as any).assessment.blockers.length > 0);
  });
}
for (const onlyIncompatible of [false, true]) {
  test(`no_match is successful early completion after ${onlyIncompatible ? "incompatible-only" : "empty"} scoped search results`, async () => {
    const source = original();
    source.candidates = [];
    const f = fixture(
      (n) =>
        n === 1
          ? response([
              call(
                "search_apple_music",
                { term: "Fixture Song Fixture Artist", storefront: "us", limit: 10 },
                "search-evidence"
              )
            ])
          : response([
              call(
                "complete_match",
                {
                  outcome: "no_match",
                  reason: "No suitable recording found within the searched storefront and queries",
                  evidence: ["search-evidence"]
                },
                "finish"
              )
            ]),
      {
        original: source,
        session: {
          ...session,
          searchPage: async () => ({
            songs: onlyIncompatible ? [song("live-only", "Fixture Song (Live)")] : [],
            total: onlyIncompatible ? 1 : 0,
            hasMore: false,
            nextOffset: null
          })
        }
      }
    );
    const result = await runAgentTrack(f.input);
    assert.equal(result.result.agentAttempt?.status, "completed");
    assert.equal(result.result.agentAttempt?.outcome, "no_match");
    assert.equal(result.fatal, false);
    assert.equal(f.bodies.length, 2);
    unchanged(result.result, source);
    const finish = f.events.filter((e) => e.event === "tool_result").at(-1);
    assert.equal(finish.result.ok, true);
    assert.equal(finish.result.runtime.llmRequestsRemaining, 6);
    assert.equal(finish.error, undefined);
  });
}
test("no_match remains allowed at the finish boundary when supported by successful empty searches", async () => {
  const source = original();
  source.candidates = [];
  const f = fixture(
    (n) =>
      n <= 6
        ? response([
            call(
              "search_apple_music",
              { term: n === 1 ? "Fixture Song Fixture Artist" : `variant-${n}`, storefront: "us", limit: 10 },
              `search-${n}`
            )
          ])
        : response([
            call(
              "complete_match",
              {
                outcome: "no_match",
                reason: "Scoped searches returned no suitable recording",
                evidence: ["search-1", "search-6"]
              },
              "finish"
            )
          ]),
    {
      original: source,
      session: { ...session, searchPage: async () => ({ songs: [], total: 0, hasMore: false, nextOffset: null }) }
    }
  );
  const result = await runAgentTrack(f.input);
  assert.equal(result.result.agentAttempt?.outcome, "no_match");
  assert.equal(f.bodies.length, 7);
  assert.equal(JSON.parse(f.bodies[6].messages.at(-1).content).runtime.finishRequired, true);
  unchanged(result.result, source);
});

test("the single correction opportunity cannot turn into another exploration loop", async () => {
  let queries = 0;
  const f = fixture(
    (n) =>
      response([
        n === 1
          ? call("complete_match", { ...matched, reason: "x".repeat(608) }, "bad")
          : call("search_apple_music", { term: "again", storefront: "us", limit: 1 }, `query-${n}`)
      ]),
    {
      session: {
        ...session,
        search: async () => {
          queries++;
          return [];
        }
      }
    }
  );
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 2);
  assert.equal(queries, 0);
  assert.equal(result.result.agentAttempt?.status, "failed");
  unchanged(result.result, f.input.original);
});
test("cancellation during feedback is a barrier to corrective requests and application", async () => {
  const controller = new AbortController();
  const f = fixture((n) => response([call("complete_match", { ...matched, reason: "x".repeat(608) }, `finish-${n}`)]), {
    signal: controller.signal,
    trace: async (event: any) => {
      if (event.event === "tool_result" && event.error) controller.abort();
    }
  });
  const result = await runAgentTrack(f.input);
  assert.equal(f.bodies.length, 1);
  assert.equal(result.result.agentAttempt?.status, "cancelled");
  unchanged(result.result, f.input.original);
});
test("a shared guest in titles alone cannot prove an unrelated principal artist", async () => {
  const source = original();
  source.track.originalName = "Fixture Song (feat. Guest)";
  source.candidates[0].name = source.track.originalName;
  source.candidates[0].artistName = "Unrelated Band";
  const f = fixture(() => response([call("complete_match", matched, "finish")]), { original: source });
  const result = await runAgentTrack(f.input);
  assert.equal(result.result.agentAttempt?.outcome, "uncertain");
  unchanged(result.result, source);
});
test("a fragment split from a band name is not a verified artist relationship", async () => {
  const source = original();
  source.track.artists = ["North/Side"];
  source.candidates[0].artistName = "Side";
  const f = fixture(() => response([call("complete_match", matched, "finish")]), { original: source });
  const result = await runAgentTrack(f.input);
  assert.equal(result.result.agentAttempt?.outcome, "uncertain");
  unchanged(result.result, source);
});
test("joined credits with individually supported source artists are not a string-equality veto", async () => {
  const source = original();
  source.track.artists = ["Alpha", "Beta"];
  source.candidates[0].artistName = "Alpha & Beta";
  const f = fixture(() => response([call("complete_match", matched, "finish")]), { original: source });
  const result = await runAgentTrack(f.input);
  assert.equal(result.result.agentAttempt?.outcome, "matched");
  assert.equal(result.result.agentAttempt?.assessment?.artistIdentity.pairs.length, 2);
});
test("query 16 is usable for account-store verification after all 15 exploration queries", async () => {
  const source = original();
  Object.assign(source.candidates[0], { storefront: "jp", isrc: "USAAA1200001", addableId: "stale" });
  let mapped = 0;
  const f = fixture(
    (n) =>
      n === 1
        ? response(
            Array.from({ length: 15 }, (_, i) => call("get_track_candidates", { offset: 0, limit: 1 }, `q-${i}`))
          )
        : response([call("complete_match", matched, "finish")]),
    {
      original: source,
      session: {
        ...session,
        songsByIsrc: async () => {
          mapped++;
          const result = song("account-id");
          result.attributes.isrc = "USAAA1200001";
          return [result];
        }
      }
    }
  );
  const result = await runAgentTrack(f.input);
  assert.equal(mapped, 1);
  assert.equal(result.result.appleMusicId, "account-id");
  assert.equal(f.events.filter((e) => e.event === "tool_result").at(-1).result.runtime.queriesRemaining, 0);
});
test("cross-store mapping also rejects a conflicting recording despite a shared Apple ISRC", async () => {
  const source = original();
  Object.assign(source.candidates[0], { storefront: "jp", isrc: "USAAA1200001" });
  const f = fixture(() => response([call("complete_match", matched, "finish")]), {
    original: source,
    session: {
      ...session,
      songsByIsrc: async () => {
        const result = song("wrong");
        Object.assign(result.attributes, { isrc: "USAAA1200001", durationInMillis: 60000 });
        return [result];
      }
    }
  });
  const result = await runAgentTrack(f.input);
  assert.equal(result.result.agentAttempt?.outcome, "uncertain");
  unchanged(result.result, source);
});

test("frozen unambiguous alias evidence supports a real match, without original score threshold veto", async () => {
  const source = original();
  source.candidates[0].artistName = "Catalog Artist";
  const aliases = snapshotFromCatalogFile(
    { version: 1, refreshedAt: "v1", sources: [], groups: [["fixtureartist", "catalogartist"]] },
    true
  );
  const f = fixture(() => response([call("complete_match", matched, "finish")]), { original: source, aliases });
  assert.equal((await runAgentTrack(f.input)).result.agentAttempt?.outcome, "matched");
});
test("search preserves relevance order and pages cached legacy results without inventing catalog totals", async () => {
  let calls = 0;
  const ranked = [song("999", "First result"), ...Array.from({ length: 14 }, (_, i) => song(String(100 + i)))];
  const t = tools({
    session: {
      ...session,
      search: async () => {
        calls++;
        return ranked;
      }
    }
  });
  const first: any = await t.execute(
    "search_apple_music",
    JSON.stringify({ term: "fixture", storefront: "us", limit: 10 }),
    "search-1"
  );
  const next: any = await t.execute(
    "search_apple_music",
    JSON.stringify({ term: "fixture", storefront: "us", limit: 10, offset: 10 }),
    "search-2"
  );
  assert.equal(first.candidates[0].name, "First result");
  assert.equal(first.total, null);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 10);
  assert.equal(next.candidates.length, 5);
  assert.equal(next.hasMore, null);
  assert.equal(next.nextOffset, null);
  assert.equal(calls, 1);
});
test("native search pagination passes bounded offsets and caches each page independently", async () => {
  const seen: number[] = [];
  const t = tools({
    session: {
      ...session,
      searchPage: async (_term: string, _store: string, offset: number) => {
        seen.push(offset);
        return {
          songs: [song(String(offset))],
          total: null,
          hasMore: offset === 0,
          nextOffset: offset === 0 ? 1 : null
        };
      }
    } as AppleApiSession
  });
  const query = (offset: number, id: string) =>
    t.execute("search_apple_music", JSON.stringify({ term: "fixture", storefront: "us", limit: 1, offset }), id);
  const a: any = await query(0, "first");
  const b: any = await query(a.nextOffset, "next");
  await query(0, "again");
  assert.deepEqual(seen, [0, 1]);
  assert.equal(b.hasMore, false);
  assert.equal(b.total, null);
  assert.notEqual(a.candidates[0].candidateKey, b.candidates[0].candidateKey);
});
