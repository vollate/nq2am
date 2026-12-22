import assert from "node:assert/strict";
import test from "node:test";
import type { AppleApiSession, AppleSong } from "../src/apple/api.js";
import { compatibleCatalogMapping } from "../src/apple/catalogMapping.js";
import { matchAppleMusic, refreshAppleMatchReportCandidates, resolveAppleMusicTrackIds } from "../src/apple/matcher.js";
import { parseRecordingMetadata } from "../src/apple/recordingMetadata.js";
import { scoreAppleRecordingEvidence } from "../src/apple/scoring.js";
import { type AppleCandidate, type AppleMatchReport, DEFAULT_MATCH_PREFERENCES as prefs } from "../src/types.js";

const source = {
  originalName: "夜の音",
  artists: ["作曲者", "鏡音リン"],
  durationMs: 180000,
  albumName: "記憶",
  source: { provider: "netease" as const, raw: {} }
};
const native: AppleSong = {
  id: "native",
  type: "songs",
  attributes: {
    name: "夜の音 (feat. 鏡音リン)",
    artistName: "作曲者",
    albumName: "記憶",
    durationInMillis: source.durationMs,
    isrc: "JPABC2200001"
  }
};
const local = (id: string, overrides: Partial<AppleSong["attributes"]> = {}): AppleSong => ({
  ...native,
  id,
  attributes: { ...native.attributes, ...overrides }
});
function session(songsByIsrc: AppleApiSession["songsByIsrc"], hit = native): AppleApiSession {
  return {
    getStorefront: async () => "tr",
    getStats: () => ({ requestCount: 0, retryCount: 0 }),
    close: async () => {},
    createPlaylist: async () => assert.fail("read only"),
    search: async () => [hit],
    songsByIsrc
  };
}
async function match(api: AppleApiSession) {
  const report = await matchAppleMusic({ provider: "netease", tracks: [source], raw: {} }, prefs, undefined, {
    sessionFactory: async () => api,
    logger: () => {}
  });
  return report.results[0];
}

test("an ordinary JP → TR bridge checks the actual recording, not just the first ISRC or Apple ID", async () => {
  const conflicts = [
    local("native", { name: "夜の音 (Live)" }),
    local("wrong-guest", { name: "夜の音 (feat. 初音ミク)" }),
    local("wrong-time", { durationInMillis: 193000 }),
    local("wrong-artist", { artistName: "別人" }),
    local("wrong-title", { name: "他の音 (feat. 鏡音リン)" }),
    local("wrong-isrc", { isrc: "JPABC2200002" })
  ];
  const result = await match(
    session(async () => [...conflicts, local("local", { name: "Night Music (feat. Kagamine Rin)" })])
  );
  assert.equal(result.appleMusicId, "local");
  assert.equal(result.selectedId, "native");
  assert.equal(result.candidates?.[0].addableStorefront, "tr");
  const conflict = await match(session(async () => conflicts));
  assert.equal(conflict.status, "ambiguous");
  assert.equal(conflict.appleMusicId, undefined);
  assert.equal(conflict.unavailableRecording, undefined);
  const refresh = await refreshAppleMatchReportCandidates({ provider: "netease", results: [conflict] });
  assert.equal(refresh.results[0].status, "ambiguous");
});

test("only a successful empty lookup means unavailable; no code, wrong account and request failure are not misses", async () => {
  let queries = 0;
  const noCode = await match(
    session(
      async () => {
        queries++;
        return [];
      },
      local("native", { isrc: undefined })
    )
  );
  assert.equal(noCode.status, "ambiguous");
  assert.equal(noCode.appleMusicId, undefined);
  assert.equal(noCode.unavailableRecording, undefined);
  assert.equal(queries, 0);
  const missing = await match(session(async () => []));
  assert.equal(missing.status, "not_found");
  assert.equal(missing.appleMusicId, undefined);
  assert.deepEqual(missing.unavailableRecording, { storefront: "tr", isrc: native.attributes.isrc });
  const failure = await match(
    session(async () => {
      throw Error("upstream");
    })
  );
  assert.equal(failure.status, "request_failed");
  assert.equal(failure.requestFailure?.operation, "isrc");
  assert.equal(failure.unavailableRecording, undefined);
  const unavailable = async () => {
    throw Error("unexpected account");
  };
  assert.equal((await match({ ...session(unavailable), getStorefront: unavailable })).status, "request_failed");
});

test("foreign ID caches are scoped to one verified account storefront for playlist resolution", async () => {
  const c: AppleCandidate = {
    id: native.id,
    score: 1,
    ...native.attributes,
    storefront: "jp",
    addableId: "stale",
    durationMs: source.durationMs
  };
  const report: AppleMatchReport = {
    provider: "netease",
    results: [{ track: source, status: "matched", selectedId: c.id, selectionSource: "manual", candidates: [c] }]
  };
  const calls: string[] = [];
  const api = session(async (_, store) => {
    calls.push(store);
    return store === "us" ? [] : [local(store)];
  });
  for (const store of ["tr", "tr", "fr"])
    assert.deepEqual(await resolveAppleMusicTrackIds(report, store, api), [store]);
  assert.deepEqual(await resolveAppleMusicTrackIds(report, "us", api), []);
  assert.equal(c.addableId, undefined);
  assert.equal(report.results[0].appleMusicId, undefined);
  delete c.isrc;
  assert.deepEqual(await resolveAppleMusicTrackIds(report, "fr", api), []);
  assert.deepEqual(calls, ["tr", "fr", "us"]);
  report.results[0].appleMusicId = "stale";
  report.results[0].candidates = [];
  assert.deepEqual(await resolveAppleMusicTrackIds(report, "tr", api), []);
});

test("same-ID localized candidates resolve the verified Agent selection rather than the first byline", async () => {
  const foreign = { id: "same", name: "夜の音", artistName: "奏者", score: 0.8, storefront: "jp" };
  const account = { ...foreign, storefront: "tr", name: "Night", addableId: "same", addableStorefront: "tr" };
  const report: AppleMatchReport = {
    provider: "netease",
    results: [
      {
        track: source,
        status: "matched",
        selectionSource: "agent",
        selectedId: "same",
        appleMusicId: "same",
        candidates: [foreign, account]
      }
    ]
  };
  assert.deepEqual(
    await resolveAppleMusicTrackIds(
      report,
      "tr",
      session(async () => assert.fail("already verified"))
    ),
    ["same"]
  );
  assert.deepEqual(
    await resolveAppleMusicTrackIds(
      report,
      "fr",
      session(async () => [])
    ),
    []
  );
});

test("a reviewed Apple performer missing from a localized byline is scoped to one recording", () => {
  const jp = {
    id: "jp",
    name: "インドア系ならトラックメイカー",
    artistName: "Yunomi & nicamoq",
    isrc: "JPV751700074",
    durationMs: 195586,
    score: 1
  };
  const tr = { ...jp, id: "1328749466", name: "Indoor Kei Nara Track Maker", artistName: "Yunomi" };
  assert.equal(compatibleCatalogMapping(jp, tr), true);
  for (const other of [
    { id: "alternate" },
    { durationMs: 195587 },
    { artistName: "Unrelated" },
    { name: "Indoor Kei Nara Track Maker (Live)" }
  ])
    assert.equal(compatibleCatalogMapping(jp, { ...tr, ...other }), false);
  assert.equal(compatibleCatalogMapping({ ...jp, artistName: "Yunomi & another singer" }, tr), false);
  assert.equal(compatibleCatalogMapping({ ...jp, isrc: "JPABC2200123" }, { ...tr, isrc: "JPABC2200123" }), false);
});

test("continuous mix evidence is checked independently of an exact title and duration", () => {
  for (const albumName of ["Night NONSTOP MIX COLLECTION", "Night (DJ Mix)", "夜 ノンストップミックス"]) {
    const request = { ...source, albumName };
    const standalone = scoreAppleRecordingEvidence(request, native, prefs);
    assert.equal(standalone.automaticEligible, false);
    assert.equal(standalone.deterministicIdentity, false);
    assert.equal(scoreAppleRecordingEvidence(request, local("mix", { albumName }), prefs).automaticEligible, true);
  }
});

test("a shared producer with a different guest cannot stop retrieval early", async () => {
  const wrong = local("wrong", { name: "夜の音 (feat. 初音ミク)" });
  const assessment = scoreAppleRecordingEvidence(source, wrong, prefs);
  assert.equal(assessment.automaticEligible, false);
  assert.equal(assessment.deterministicIdentity, false);
  let searches = 0;
  const result = await match({
    ...session(async () => [local("right")]),
    search: async () => [++searches === 1 ? wrong : native]
  });
  assert.equal(searches, 2);
  assert.equal(result.appleMusicId, "right");
});

test("hyphenated credits and reviewed names with slash are intact; no extra version is made from a hyphenated title", () => {
  assert.deepEqual(parseRecordingMetadata("Song (feat. Jean-Ken Johnny)").featuredArtists, ["jean-ken johnny"]);
  assert.deepEqual(parseRecordingMetadata("Song feat.Nobunaga").featuredArtists, ["nobunaga"]);
  assert.deepEqual(parseRecordingMetadata("Song featuringNew").featuredArtists, []);
  assert.deepEqual(parseRecordingMetadata("歌 feat. +α/あるふぁきゅん。").featuredArtists, ["+α/あるふぁきゅん。"]);
  assert.equal(parseRecordingMetadata("Day-break (Vocalist Ver.)").versionDescriptors.length, 1);
});
