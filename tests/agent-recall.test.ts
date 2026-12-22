import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_LIMITS, budgetStatus } from "../server/agent/budget.js";
import { planAgentRecoverySearches, type RecoverySearch } from "../server/agent/recovery.js";
import { TrackTools } from "../server/agent/tools.js";
import type { AppleApiSession, AppleSong } from "../src/apple/api.js";
import { emptyArtistAliasSnapshot, snapshotFromCatalogFile } from "../src/apple/artistAliasIndex.js";
import { aliasKey } from "../src/apple/recordingMetadata.js";
import { DEFAULT_MATCH_PREFERENCES, type NormalizedTrack } from "../src/types.js";

const track: NormalizedTrack = {
  originalName: "Starlight (主题曲)",
  artists: ["米津玄師"],
  durationMs: 180000,
  source: { provider: "qq", raw: {} }
};
const prefs = { ...DEFAULT_MATCH_PREFERENCES, nativeSearch: false };
const input = {
  track,
  accountStorefront: "us",
  preferences: prefs,
  aliases: emptyArtistAliasSnapshot(),
  budget: budgetStatus(1, 0, AGENT_LIMITS.trackMs, 0, 0)
};
const song = (id: string, name: string): AppleSong => ({
  id,
  type: "songs",
  attributes: { name, artistName: "Kenshi Yonezu", albumName: "Fixture Album", durationInMillis: 180000 }
});

function toolsFor(searchPage: NonNullable<AppleApiSession["searchPage"]>) {
  const session: AppleApiSession = {
    searchPage,
    search: async () => {
      throw new Error("Unexpected legacy search");
    },
    songsByIsrc: async () => {
      throw new Error("Unexpected ISRC lookup");
    },
    getStorefront: async () => "us",
    createPlaylist: async () => {
      throw new Error("Unexpected playlist write");
    },
    close: async () => {},
    getStats: () => ({ requestCount: 0, retryCount: 0 })
  };
  return new TrackTools(
    { track, status: "not_found" },
    session,
    input.aliases,
    prefs,
    "us",
    new Map(),
    new AbortController().signal,
    async () => {}
  );
}

async function search(tools: TrackTools, args: RecoverySearch, id: string) {
  return (await tools.execute("search_apple_music", JSON.stringify(args), id)) as {
    candidates: Array<{ candidateKey: string; name: string }>;
    nextOffset: number | null;
  };
}

const initial = { term: "Starlight (主题曲) 米津玄師", storefront: "us", offset: 0, limit: 10 };
const emptyPage = { songs: [], total: 0, hasMore: false, nextOffset: null };

test("fallback recovers a missed catalog credit without promoting an incompatible version", async () => {
  const requests: string[] = [];
  const tools = toolsFor(async (term) => {
    requests.push(term);
    return term === "starlight Kenshi Yonezu"
      ? { ...emptyPage, songs: [song("live", "Starlight (Live)"), song("studio", "Starlight")], total: 2 }
      : emptyPage;
  });
  const first = await search(tools, initial, "first");
  assert.deepEqual(first.candidates, []);
  const plan = planAgentRecoverySearches({
    ...input,
    // Dedupe cosmetic spellings without folding distinct script forms together.
    searched: [{ ...initial, term: "  ＳＴＡＲＬＩＧＨＴ (主题曲)   米津玄師 ", nextOffset: first.nextOffset }],
    budget: budgetStatus(2, tools.queries, AGENT_LIMITS.trackMs, 0, 0)
  });
  assert.deepEqual(
    plan.map(({ term }) => term),
    ["starlight 米津玄師", "starlight Kenshi Yonezu", "starlight"]
  );
  let recovered: Awaited<ReturnType<typeof search>>["candidates"] = [];
  for (const [i, query] of plan.entries()) {
    recovered = (await search(tools, query, `recall-${i}`)).candidates;
    if (recovered.length) break;
  }
  assert.deepEqual(requests, [initial.term, "starlight 米津玄師", "starlight Kenshi Yonezu"]);
  assert.equal(tools.queries, requests.length);
  assert.deepEqual(
    recovered.map(({ name }) => name),
    ["Starlight (Live)", "Starlight"]
  );

  const complete = (candidateKey: string) =>
    tools.complete(
      JSON.stringify({
        outcome: "matched",
        candidateKey,
        reason: "Check recording metadata",
        evidence: [candidateKey]
      })
    );
  assert.equal((await complete(recovered[0].candidateKey)).conclusion.outcome, "uncertain");
  assert.equal((await complete(recovered[1].candidateKey)).selected?.addableId, "studio");
});

test("follow a reported next offset without repeating an exhausted page or inventing another", async () => {
  const requests: Array<{ offset: number; limit: number }> = [];
  const tools = toolsFor(async (_term, _store, offset, limit) => {
    requests.push({ offset, limit });
    return offset === 0
      ? { songs: [song("other", "Different Song")], total: null, hasMore: true, nextOffset: 7 }
      : { songs: [song("studio", "Starlight")], total: null, hasMore: null, nextOffset: null };
  });
  const first = await search(tools, { ...initial, limit: 1 }, "page-one");
  const searched = [{ ...initial, nextOffset: first.nextOffset }];
  const [next] = planAgentRecoverySearches({ ...input, searched });
  assert.deepEqual(next, { ...initial, offset: 7 });
  const second = await search(tools, next, "page-two");
  assert.equal(second.candidates[0].name, "Starlight");
  const remaining = planAgentRecoverySearches({ ...input, searched: [...searched, { ...next, nextOffset: null }] });
  assert.ok(remaining.every(({ offset, term }) => offset === 0 && term !== initial.term));
  assert.deepEqual(requests, [
    { offset: 0, limit: 1 },
    { offset: 7, limit: 10 }
  ]);
});

test("respect storefront preferences, exploration bounds and finish-only admission", () => {
  const setup = {
    ...input,
    preferences: { ...prefs, storefront: "gb" },
    nativeStorefronts: ["jp", "../us", "kr"],
    searched: [
      { ...initial, storefront: "jp", nextOffset: 1 },
      { ...initial, nextOffset: 100001 }
    ]
  };
  const restricted = planAgentRecoverySearches(setup);
  assert.deepEqual(new Set(restricted.map(({ storefront }) => storefront)), new Set(["us", "gb"]));
  assert.equal(restricted.length, 4);
  assert.ok(restricted.every(({ offset }) => offset === 0));
  const enabled = { ...setup, preferences: { ...setup.preferences, nativeSearch: true } };
  const almostSpent = budgetStatus(2, AGENT_LIMITS.explorationQueries - 1, AGENT_LIMITS.trackMs, 0, 0);
  assert.deepEqual(planAgentRecoverySearches({ ...enabled, budget: almostSpent }), [
    { ...initial, storefront: "jp", offset: 1 }
  ]);
  for (const budget of [
    budgetStatus(2, AGENT_LIMITS.explorationQueries, AGENT_LIMITS.trackMs, 0, 0),
    budgetStatus(AGENT_LIMITS.llmRequests - 2, 0, AGENT_LIMITS.trackMs, 0, 0),
    budgetStatus(2, 0, AGENT_LIMITS.trackMs, AGENT_LIMITS.trackMs - 30000, 0),
    budgetStatus(2, 0, AGENT_LIMITS.trackMs, 0, 1)
  ])
    assert.deepEqual(planAgentRecoverySearches({ ...enabled, budget }), []);
});

test("use unambiguous snapshot aliases, but not homonyms, and omit overlong terms", () => {
  const aliases = snapshotFromCatalogFile(
    {
      version: 1,
      refreshedAt: "2025-01-01T00:00:00Z",
      sources: [],
      groups: [
        ["藝名", "別名", "同名"],
        ["同名", "其他名字"]
      ].map((group) => group.map(aliasKey))
    },
    true
  );
  const terms = (artist: string) =>
    planAgentRecoverySearches({
      ...input,
      aliases,
      track: { ...track, originalName: "Starlight", artists: [artist], albumName: "Fixture Album" }
    }).map(({ term }) => term);
  assert.deepEqual(terms("藝名"), ["Starlight 藝名", "starlight 别名", "starlight Fixture Album", "starlight"]);
  assert.deepEqual(terms("同名"), ["Starlight 同名", "starlight Fixture Album", "starlight"]);
  assert.deepEqual(terms("a".repeat(200)), ["starlight Fixture Album", "starlight"]);
});
