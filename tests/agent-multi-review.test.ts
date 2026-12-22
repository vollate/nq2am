import assert from "node:assert/strict";
import test from "node:test";
import { assessCandidate } from "../server/agent/assessment.js";
import { type AgentBatch, albumSearchLead, isAlbumEdition, prepareAgentBatch } from "../server/agent/batchReview.js";
import { alternateTitleSearch } from "../server/agent/recovery.js";
import { releaseSearchLead, reviewRelease } from "../server/agent/releaseReview.js";
import { runAgentTrack, type TrackExecution } from "../server/agent/runner.js";
import { emptyArtistAliasSnapshot, snapshotFromCatalogFile } from "../src/apple/artistAliasIndex.js";
import { aliasKey } from "../src/apple/recordingMetadata.js";
import type { ReleaseEntry } from "../src/apple/releaseIndex.js";
import {
  type AppleCandidate,
  type AppleMatchResult,
  DEFAULT_MATCH_PREFERENCES,
  type NormalizedTrack
} from "../src/types.js";

const aliases = snapshotFromCatalogFile(
  {
    version: 1,
    refreshedAt: "2026-01-01",
    sources: [],
    groups: [
      ["snowfall", "fuyuki"],
      ["snowfall", "mildwinter"],
      ["灯火", "tomoshibi"],
      ["lunarcity", "ルナ"]
    ]
  },
  true
);
const track: NormalizedTrack = {
  originalName: "Lantern Lake",
  artists: ["Snow Fall", "灯火"],
  albumName: "Paper Walls",
  durationMs: 192020,
  source: { provider: "netease", raw: { private: "not-for-model" } }
};
const pick: AppleCandidate = {
  name: "Lantern Lake (feat. Tomoshibi)",
  artistName: "Snow Fall",
  albumName: "Paper Walls",
  durationMs: 192020,
  id: "100",
  isrc: "JPABC2200010",
  releaseDate: "2023-11-19",
  score: 0.7,
  storefront: "tr"
};
const key = "candidate-1";
const selection = { candidateKey: key, outcome: "matched", evidence: [key], reason: "selector-private-rationale" };
const review = { candidateKey: key, verdict: "support" };
function call(name: string, args: unknown, id = "tool-id") {
  return {
    type: "function",
    id,
    function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) }
  };
}
function fixture(verdict: unknown = review, operation = "review_recording") {
  const bodies: Array<{ messages: Array<{ content: string }>; tools: Array<{ function: { name: string } }> }> = [];
  const events: Array<Record<string, unknown>> = [];
  const sequence = [[call("complete_match", selection)], [call(operation, verdict)]];
  const input: TrackExecution = {
    aliases,
    accountStore: "tr",
    cache: new Map(),
    prefs: DEFAULT_MATCH_PREFERENCES,
    original: {
      status: "ambiguous",
      track,
      candidates: [pick, { ...pick, id: "second", name: "unrelated-alternative" }],
      selectedId: "keep"
    },
    runId: "multi",
    settings: { model: "offline", baseUrl: "http://localhost:8080/v1" },
    signal: new AbortController().signal,
    session: {
      close: async () => {},
      createPlaylist: async () => assert.fail(),
      getStats: () => ({ requestCount: 0, retryCount: 0 }),
      getStorefront: async () => "tr",
      search: async () => [],
      songsByIsrc: async () => []
    },
    transport: async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: sequence.shift() } }],
        usage: { prompt_tokens: 23, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 1 } }
      });
    },
    trace: async (event) => {
      events.push(structuredClone(event) as Record<string, unknown>);
    }
  };
  return { input, events, bodies, sequence };
}

test("the selector and isolated critic share actual usage but not prompts, rationale, tools or alternative candidates", async () => {
  const f = fixture();
  const { result, usage } = await runAgentTrack(f.input);
  assert.equal(result.appleMusicId, pick.id);
  assert.deepEqual(result.agentAttempt?.review, review);
  assert.deepEqual(usage, { requests: 2, inputTokens: 46, outputTokens: 18, cachedTokens: 2 });
  const [selector, critic] = f.bodies;
  const context = JSON.parse(selector.messages[1].content);
  assert.equal(context.artistReview.candidateKey, key);
  assert.equal(context.artistReview.evidenceRef, undefined);
  assert.equal(context.runtime.explorationQueriesRemaining, 14);
  assert.ok(context.candidates[0].assessment.creditBasis.length);
  assert.equal(critic.messages.length, 2);
  assert.deepEqual(
    critic.tools.map((t) => t.function.name),
    ["review_recording"]
  );
  assert.equal(JSON.parse(critic.messages[1].content).credits.length, 2);
  assert.doesNotMatch(JSON.stringify(critic), /selector-private|unrelated-alternative|complete_match|not-for-model/);
  assert.deepEqual(
    f.events.filter((e) => e.origin === "specialist").map((e) => e.event),
    ["tool_request", "tool_result"]
  );
  assert.equal(f.events.filter((e) => e.event === "independent_review").length, 1);
});

for (const [label, args, operation] of [
  ["veto", { ...review, verdict: "conflict" }],
  ["insufficient", { ...review, verdict: "insufficient" }],
  ["substitution", { ...review, candidateKey: "candidate-2" }],
  ["extra field", { ...review, extra: true }],
  ["invalid JSON", "{"],
  ["wrong tool", review, "search_apple_music"]
] as const)
  test(`critic ${label} cannot write a selection`, async () => {
    const f = fixture(args, operation);
    const { result, usage } = await runAgentTrack(f.input);
    const { agentAttempt, ...rest } = result;
    assert.equal(usage.requests, 2);
    assert.equal(agentAttempt?.outcome, "uncertain");
    assert.equal(agentAttempt?.review?.verdict, label === "veto" ? "conflict" : "insufficient");
    assert.deepEqual(rest, f.input.original);
  });

test("one oversized alias batch gets actionable feedback without lookup, truncation or evidence", async () => {
  const f = fixture();
  const query = (names: string[], id: string) => call("lookup_artist_aliases", { names }, id);
  f.sequence.unshift([query(["A", "B", "C", "D", "E", "F"], "wide")], [query(["灯火"], "narrow")]);
  const { result, usage } = await runAgentTrack(f.input);
  const rejected = JSON.parse(f.bodies[1].messages.at(-1)?.content ?? "null");
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.issues[0].maximum, 5);
  assert.equal(rejected.error.issues[0].actual, 6);
  assert.equal(rejected.evidenceRef, undefined);
  assert.equal(rejected.runtime.explorationQueriesRemaining, 14);
  const success = JSON.parse(f.bodies[2].messages.at(-1)?.content ?? "null");
  assert.equal(success.evidenceRef, "narrow");
  assert.equal(success.results.length, 1);
  assert.equal(result.agentAttempt?.review?.verdict, "support");
  assert.equal(result.appleMusicId, pick.id);
  assert.equal(usage.requests, 4);
});

test("oversized alias feedback cannot be cited, repeated indefinitely or used for unrelated schema violations", async () => {
  const names = ["A", "B", "C", "D", "E", "F"];
  const wide = call("lookup_artist_aliases", { names }, "wide");
  const a = fixture();
  a.sequence.unshift([wide], [call("complete_match", { ...selection, evidence: [key, "wide"] }, "bad-evidence")]);
  assert.equal((await runAgentTrack(a.input)).result.appleMusicId, pick.id);
  const error = JSON.parse(a.bodies[2].messages.at(-1)?.content ?? "null").error;
  assert.equal(error.code, "UNKNOWN_EVIDENCE");
  assert.ok(!error.allowedEvidence.includes("wide"));
  const b = fixture();
  b.sequence.unshift([wide], [{ ...wide, id: "wide-again" }]);
  assert.equal((await runAgentTrack(b.input)).result.agentAttempt?.status, "failed");
  assert.equal(b.bodies.length, 2);
  const c = fixture();
  c.sequence.unshift([call("lookup_artist_aliases", { names, extra: true }, "unsafe")]);
  assert.equal((await runAgentTrack(c.input)).result.agentAttempt?.status, "failed");
  assert.equal(c.bodies.length, 1);
});

test("the model sees short references for identical pages and a fresh full view after a catalog change", async () => {
  const f = fixture();
  f.sequence.unshift(
    [call("get_track_candidates", { offset: 0, limit: 1 }, "again")],
    [call("search_apple_music", { term: "Lantern", storefront: "tr", limit: 2 }, "update")]
  );
  f.input.session.search = async () => [
    {
      id: pick.id,
      type: "songs",
      attributes: {
        name: "Lantern Lake (Live)",
        artistName: pick.artistName,
        albumName: "Paper Walls",
        durationInMillis: pick.durationMs,
        isrc: pick.isrc
      }
    }
  ];
  const { result } = await runAgentTrack(f.input);
  const repeated = JSON.parse(f.bodies[1].messages.at(-1)?.content ?? "null");
  assert.deepEqual(repeated.candidates, [{ candidateKey: key, unchanged: true }]);
  const changed = JSON.parse(f.bodies[2].messages.at(-1)?.content ?? "null");
  assert.equal(changed.candidates[0].name, "Lantern Lake (Live)");
  assert.equal(result.agentAttempt?.outcome, "uncertain");
  assert.equal(result.selectedId, "keep");
  assert.equal(f.bodies.length, 3);
});

test("running out of time or all eight HTTP slots never bypasses independent review", async () => {
  for (const time of [true, false]) {
    const f = fixture();
    if (time) f.input.timeoutMs = 29000;
    else
      for (let n = 1; n <= 7; n++)
        f.sequence.unshift([call("get_track_candidates", { offset: 0, limit: 1 }, `more-${n}`)]);
    const { result, usage } = await runAgentTrack(f.input);
    assert.equal(result.agentAttempt?.review?.verdict, "budget");
    assert.equal(result.agentAttempt?.outcome, "uncertain");
    assert.equal(result.selectedId, "keep");
    assert.equal(usage.requests, time ? 1 : 8);
  }
});

test("cancellation after a critic's support is a write barrier", async () => {
  const f = fixture(),
    controller = new AbortController();
  f.input.signal = controller.signal;
  f.input.trace = async (event) => {
    if ((event as { event: string }).event === "independent_review") controller.abort();
  };
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.agentAttempt?.status, "cancelled");
  assert.equal(result.selectedId, "keep");
});

test("an ambiguous lookup is not a valid positive citation even when another credit corroborates the name", async () => {
  const f = fixture();
  f.sequence[0] = [call("complete_match", { ...selection, evidence: [key, "artist-check"] })];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.agentAttempt?.outcome, "uncertain");
  assert.ok(result.agentAttempt?.assessment?.blockers.includes("ambiguous_alias_reference"));
  assert.equal(f.bodies.length, 1);
});

test("the critic receives the independently mapped account entry and cannot approve an incompatible mapping", async () => {
  for (const suffix of ["", " (Live)"]) {
    const f = fixture();
    const name = "夜に (feat. しずく)";
    f.input.original.track = { ...track, originalName: name, artists: ["Velvet Room", "しずく"] };
    f.input.original.candidates = [{ ...pick, storefront: "jp", name, artistName: "Velvet Room" }];
    f.input.session.songsByIsrc = async () => [
      {
        id: pick.id,
        type: "songs",
        attributes: {
          name: `At Night (feat. Shizuku)${suffix}`,
          artistName: "Velvet Room",
          albumName: "Paper Walls",
          durationInMillis: pick.durationMs,
          releaseDate: pick.releaseDate,
          isrc: pick.isrc
        }
      }
    ];
    const { result } = await runAgentTrack(f.input);
    assert.equal(result.agentAttempt?.outcome, suffix ? "uncertain" : "matched");
    assert.equal(f.bodies.length, suffix ? 1 : 2);
    if (!suffix) {
      const data = JSON.parse(f.bodies[1].messages[1].content);
      assert.equal(data.mapping, "localized_credits");
      assert.equal(data.account.storefront, "tr");
      assert.equal(data.account.sameIsrc, true);
      assert.equal(data.account.name, "At Night (feat. Shizuku)");
    }
  }
});

test("conditional account credits must not evade review through an unambiguous native display", async () => {
  const f = fixture({ candidateKey: key, verdict: "conflict" });
  f.input.aliases = snapshotFromCatalogFile(
    {
      version: 1,
      refreshedAt: "2026-01-01",
      sources: [],
      groups: [
        ["森灯", "lantern"],
        ["lantern", "cloud"]
      ]
    },
    true
  );
  f.input.original.track = { ...track, artists: ["森灯"] };
  f.input.original.candidates = [{ ...pick, name: track.originalName, artistName: "森灯", storefront: "jp" }];
  f.input.session.songsByIsrc = async () => [
    {
      id: pick.id,
      type: "songs",
      attributes: {
        name: track.originalName,
        artistName: "Lantern",
        albumName: "Paper Walls",
        durationInMillis: pick.durationMs,
        releaseDate: pick.releaseDate,
        isrc: pick.isrc
      }
    }
  ];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.agentAttempt?.review?.verdict, "conflict");
  const proof = JSON.parse(f.bodies[1].messages[1].content);
  assert.equal(proof.credits[0].basis, "normalized_name");
  assert.equal(proof.accountEvidence.artistIdentity.pairs[0].basis, "anchored_alias");
  assert.ok(proof.accountEvidence.artistIdentity.anchors.length);
  assert.deepEqual(result.agentAttempt?.assessment?.accountEvidence, proof.accountEvidence);
  assert.equal(result.agentAttempt?.outcome, "uncertain");
  assert.equal(result.selectedId, "keep");
});

const song: ReleaseEntry = {
  source: "utaitedb",
  albumId: 31,
  songId: 42,
  disc: 2,
  track: 4,
  albums: ["宵空", "Evening Sky"],
  titles: ["月の影", "Moon Shadow"],
  artists: [
    { names: ["Maya"], roles: ["Vocalist"] },
    { names: ["Daybreak"], roles: ["Arranger"], type: "Producer" }
  ],
  albumArtists: [],
  albumGroups: [["Blue Room"]],
  songType: "Original"
};
const requested: NormalizedTrack = {
  ...track,
  originalName: "月の影",
  albumName: "宵空 (Evening Sky)",
  artists: ["Maya"]
};
const local: AppleCandidate = {
  ...pick,
  name: "Moon Shadow",
  albumName: "Evening Sky",
  artistName: "Blue Room",
  discNumber: 2,
  trackNumber: 4
};
const batch = (...entries: ReleaseEntry[]): AgentBatch => ({
  aliases,
  releases: new Map(),
  index: { byAlbum: new Map([[aliasKey("宵空"), entries]]) }
});
const check = (candidate = local, entry = song, source = requested) =>
  reviewRelease(source, candidate, aliases, batch(entry).index);

test("the bilingual, uniquely linked release is track evidence, never a global alias or another disc's credit", () => {
  assert.deepEqual(check()?.catalogCredit, { source: "utaitedb", albumId: 31, songId: 42, disc: 2, track: 4 });
  assert.equal(releaseSearchLead(requested, aliases, batch(song).index), "宵空 (Evening Sky) Blue Room");
  assert.equal(reviewRelease(requested, local, aliases, batch(song, { ...song, track: 9 }).index), undefined);
  for (const change of [
    { discNumber: 1 },
    { trackNumber: 5 },
    { name: "Moon Shadow (Cover)" },
    { name: "Moon Shadow (feat. Another)" },
    { artistName: "Daybreak" },
    { artistName: "Blue & Room" },
    { albumName: "Elsewhere" },
    { durationMs: 193000 }
  ])
    assert.equal(check({ ...local, ...change }), undefined);
  for (const change of [
    { albumName: "宵空 (Anything)" },
    { artists: ["Else"] },
    { artists: ["Maya", "Extra"] },
    { originalName: "月の影 (Live)" }
  ])
    assert.equal(check(local, song, { ...requested, ...change }), undefined);
  for (const entry of [
    { ...song, artists: [{ names: ["Maya"], roles: ["Illustrator"] }] },
    { ...song, artists: [{ names: ["Maya"], roles: ["Vocalist"], support: true }] },
    { ...song, artists: [...song.artists, { names: ["Uncredited Voice"], roles: ["Vocalist"] }] }
  ])
    assert.equal(check(local, entry), undefined);
  assert.equal(assessCandidate(requested, local, aliases, "tr").artistIdentity.status, "unknown");
  assert.throws(() => assessCandidate(requested, local, emptyArtistAliasSnapshot(), "tr", batch(song)), /snapshot/);
});

test("a documented remix may resolve an omitted generic label, not a different singer, mix, composer or time", () => {
  const entry: ReleaseEntry = {
    ...song,
    songType: "Remix",
    otherCredits: [{ names: ["Breeze"], roles: ["Composer"], support: true }]
  };
  const source = { ...requested, artists: ["Maya", "Breeze", "Daybreak"] };
  const remix = { ...local, artistName: "Maya (Blue Room)", name: "Moon Shadow (feat. Breeze & Daybreak) [Remix]" };
  const a = assessCandidate(source, remix, aliases, "tr", batch(entry));
  assert.equal(a.versionBasis, "catalog_remix");
  assert.equal(a.artistIdentity.pairs.length, 3);
  assert.deepEqual(a.blockers, []);
  for (const change of [
    { artistName: "Maya (Other)" },
    { name: "Moon Shadow (feat. Breeze & Daybreak) [Blue Remix]" },
    { durationMs: 192021 },
    { name: "Moon Shadow (feat. Breeze & Daybreak) [Live]" }
  ])
    assert.equal(check({ ...remix, ...change }, entry, source), undefined);
  assert.equal(check(remix, song, source), undefined);
  assert.equal(check(remix, entry, { ...source, originalName: "月の影 (Acoustic)" }), undefined);
});

test("a verified later track is offered to the selector, then independently reviewed before application", async () => {
  const f = fixture();
  f.input.batch = batch(song);
  f.input.original = {
    status: "ambiguous",
    track: requested,
    candidates: [
      ...Array.from({ length: 5 }, (_, i) => ({ ...local, id: String(i), name: "Moon Shadow (Live)" })),
      local
    ]
  };
  const candidateKey = "candidate-6";
  f.sequence[0] = [call("complete_match", { ...selection, candidateKey, evidence: [candidateKey] })];
  f.sequence[1] = [call("review_recording", { ...review, candidateKey })];
  const { result } = await runAgentTrack(f.input);
  assert.equal(result.appleMusicId, local.id);
  const data = JSON.parse(f.bodies[0].messages[1].content);
  assert.equal(data.additionalCandidate.candidateKey, candidateKey);
  assert.equal(data.artistReview.trackCredit.songId, song.songId);
  const evidence = JSON.parse(f.bodies[1].messages[1].content);
  assert.equal(evidence.catalogTrack.albumId, song.albumId);
  assert.deepEqual(evidence.trackRoles, { vocalists: ["Maya"], billedGroups: ["Blue Room"], songType: "Original" });
});

function row(i: number, offset = -900): AppleMatchResult & { candidates: AppleCandidate[] } {
  const title = `Signal ${i}`;
  const variant = offset ? " (Ver. Paper Walls)" : "";
  return {
    status: "ambiguous",
    track: { ...track, originalName: title, artists: ["Snow Fall"], albumCoverUrl: "https://example.test/source.png" },
    candidates: [
      {
        ...pick,
        id: String(i),
        isrc: `JPABC220001${i}`,
        name: title + variant,
        url: `https://music.apple.com/tr/album/paper-walls/9988?i=${i}`,
        durationMs: 192020 + offset
      }
    ]
  };
}
const freeze = (...rows: AppleMatchResult[]) => prepareAgentBatch(rows, aliases, new AbortController().signal);
test("batch corroboration requires a distinct ordinary track on the same release with a consistent label and offset", async () => {
  const first = row(1),
    second = row(2, -899),
    c = first.candidates[0];
  const trusted = await freeze(second, first);
  assert.equal(isAlbumEdition(trusted, first.track, c), true);
  assert.equal(assessCandidate(first.track, c, aliases, "tr", trusted).versionBasis, "release_edition");
  for (const other of [
    first,
    row(2, -400),
    row(2, 0),
    { ...second, selectionSource: "manual" as const },
    { ...second, selectionSource: "agent" as const },
    { ...second, track: { ...second.track, albumCoverUrl: undefined } },
    { ...second, candidates: [{ ...second.candidates[0], isrc: c.isrc }] }
  ]) {
    assert.equal(isAlbumEdition(await freeze(first, other), first.track, c), false);
  }
  assert.equal(
    isAlbumEdition(trusted, first.track, { ...c, url: "https://other.test/tr/album/paper-walls/9988?i=1" }),
    false
  );
  assert.equal(isAlbumEdition(trusted, first.track, { ...c, name: "Signal 1 (Ver. Piano)" }), false);
  assert.equal(isAlbumEdition(trusted, first.track, { ...c, name: "Signal 1 (Live)" }), false);
  assert.equal(isAlbumEdition(trusted, first.track, { ...c, artistName: "Snow & Fall" }), false);
  const conflicting = { ...second, track: { ...second.track, artists: ["Snow & Fall"] } };
  assert.equal(isAlbumEdition(await freeze(first, conflicting), first.track, c), false);
  assert.equal(
    albumSearchLead(await freeze(row(1, 0), row(2, 0), row(3, 0)), first.track, "tr"),
    "Paper Walls Snow Fall"
  );
});

test("ornaments change one retrieval hint, not version or identity, and never override storefront opt-out", () => {
  const search = {
    track: { ...track, originalName: "Moon (Remix)☆", artists: ["Lunar City"] },
    accountStorefront: "tr",
    preferences: DEFAULT_MATCH_PREFERENCES,
    aliases,
    budget: { finishRequired: false, explorationQueriesRemaining: 3 }
  };
  const hint = alternateTitleSearch(search);
  assert.equal(hint?.term, "Moon (Remix) Lunar City");
  assert.equal(hint?.storefront, "jp");
  assert.equal(
    alternateTitleSearch({ ...search, preferences: { ...search.preferences, nativeSearch: false } })?.storefront,
    "tr"
  );
  assert.equal(
    alternateTitleSearch({ ...search, budget: { finishRequired: true, explorationQueriesRemaining: 3 } }),
    undefined
  );
  assert.equal(
    alternateTitleSearch({ ...search, track: { ...search.track, originalName: "Moon (Remix)" } }),
    undefined
  );
});
