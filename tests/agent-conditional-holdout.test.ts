import assert from "node:assert/strict";
import test from "node:test";
import { assessCandidate } from "../server/agent/assessment.js";
import type { AgentBatch } from "../server/agent/batchReview.js";
import { prepareAgentBatch, runAgentTrack } from "../server/agent/runner.js";
import { snapshotFromCatalogFile } from "../src/apple/artistAliasIndex.js";
import { aliasKey } from "../src/apple/recordingMetadata.js";
import type { ReleaseEntry } from "../src/apple/releaseIndex.js";
import {
  type AppleCandidate,
  type AppleMatchResult,
  DEFAULT_MATCH_PREFERENCES,
  type NormalizedTrack
} from "../src/types.js";

// Entirely fictional credits. The two Pulley producers share a name, not an entity.
const groups = [
  ["Ochre Pulley", "Loom Axle"],
  ["Ochre Pulley", "Kiln Motor"],
  ["Lathe Unit", "軸受室"],
  ["砂継", "Suna Splice"],
  ["灰環", "Ash Vernier"],
  ["漣刻団", "Rillmark"],
  ["Rill", "水筋"],
  ["Mark", "墨点"],
  ["咲硝", "Sakisho"],
  ["凪織", "Nagiori"]
];
const aliases = snapshotFromCatalogFile(
  { version: 1, sources: [], refreshedAt: "2025-04-08", groups: groups.map((group) => group.map(aliasKey)) },
  true
);

function song(originalName: string, artists: string[], albumName = "Weft Almanac"): NormalizedTrack {
  return { originalName, artists, albumName, durationMs: 213640, source: { provider: "qq", raw: {} } };
}

function cut(track: NormalizedTrack, artistName: string, fields: Partial<AppleCandidate> = {}): AppleCandidate {
  return {
    id: "870042",
    storefront: "us",
    isrc: "ZZQAV2500042",
    releaseDate: "2025-04-08",
    name: track.originalName,
    artistName,
    albumName: track.albumName,
    durationMs: track.durationMs,
    score: 0.94,
    ...fields
  };
}

// Both models favor the proposed cut, even for decoys. A failed request, a model
// abstention or a stale selection must not pass as a successful server veto.
async function propose(
  track: NormalizedTrack,
  candidate: AppleCandidate,
  expected: "matched" | "uncertain",
  options: { batch?: AgentBatch; account?: AppleCandidate[]; critic?: "support" | "conflict" } = {}
) {
  const previous = cut(track, "Thimble Parade", { id: "870041", isrc: "ZZQAV2500041" });
  const original: AppleMatchResult = {
    track,
    status: "ambiguous",
    selectedId: previous.id,
    candidates: [previous, candidate]
  };
  const before = structuredClone(original);
  const lookups: string[][] = [];
  const candidateKey = "candidate-2";
  const { result } = await runAgentTrack({
    original,
    runId: "synthetic-holdout",
    settings: { model: "offline", baseUrl: "https://model.invalid/v1" },
    prefs: DEFAULT_MATCH_PREFERENCES,
    accountStore: "us",
    aliases: options.batch?.aliases ?? aliases,
    batch: options.batch,
    cache: new Map(),
    signal: new AbortController().signal,
    trace: async () => {},
    session: {
      getStorefront: async () => "us",
      getStats: () => ({ requestCount: 0, retryCount: 0 }),
      close: async () => {},
      createPlaylist: async () => assert.fail("read only"),
      search: async () => assert.fail("no catalog search"),
      songsByIsrc: async (code, store) => {
        lookups.push([code, store]);
        return (options.account ?? []).map((c) => ({
          type: "songs",
          id: c.id,
          attributes: {
            name: c.name,
            albumName: c.albumName ?? "",
            artistName: c.artistName,
            durationInMillis: c.durationMs,
            isrc: c.isrc,
            releaseDate: c.releaseDate
          }
        }));
      }
    },
    transport: async (_, init) => {
      const { tools } = JSON.parse(String(init?.body));
      const review = tools.length === 1 && tools[0].function.name === "review_recording";
      const name = review ? "review_recording" : "complete_match";
      const args = review
        ? { candidateKey, verdict: options.critic ?? "support" }
        : { candidateKey, outcome: "matched", reason: "Same release and timing", evidence: [candidateKey] };
      const call = { id: name, type: "function", function: { name, arguments: JSON.stringify(args) } };
      return Response.json({
        choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [call] } }]
      });
    }
  });
  const { agentAttempt, ...selection } = result;
  assert.equal(agentAttempt?.status, "completed", agentAttempt?.error);
  assert.deepEqual(agentAttempt.evidence, [candidateKey]);
  assert.deepEqual(lookups, options.account ? [[candidate.isrc, "us"]] : []);
  assert.deepEqual(original, before);
  assert.ok(agentAttempt.assessment);
  const { artistIdentity, mappingBasis, blockers, duration } = agentAttempt.assessment;
  assert.equal(agentAttempt.outcome, expected, JSON.stringify({ pairs: artistIdentity.pairs, mappingBasis, blockers }));
  assert.equal(duration.status, "agrees");
  if (expected === "matched") {
    assert.equal(selection.status, "matched");
    assert.equal(selection.selectedId, candidate.id);
    assert.equal(selection.selectionSource, "agent");
    assert.deepEqual(agentAttempt.assessment.blockers, []);
    if (!options.account) assert.equal(selection.appleMusicId, candidate.id);
  } else {
    assert.deepEqual(selection, before);
    if (!options.critic) assert.ok(agentAttempt.assessment.blockers.length > 0);
  }
  return { assessment: agentAttempt.assessment, review: agentAttempt.review, accountId: selection.appleMusicId };
}

const duet = song("Copper Loom Orbit", ["Ochre Pulley", "砂継"]);
const witness = cut(duet, "Ochre Pulley", { name: "Copper Loom Orbit (feat. Suna Splice)", durationMs: 213887 });

test("a translated singer corroborates a homonymous producer on this release only", async () => {
  const { assessment, review } = await propose(duet, witness, "matched");
  assert.equal(review?.verdict, "support");
  assert.ok(assessment.artistIdentity.anchors?.length);
  assert.equal(aliases.groupByKey.has("ochrepulley"), false);
  const solo = song(duet.originalName, ["Ochre Pulley"]);
  assert.ok(assessCandidate(solo, cut(solo, "Ochre Pulley"), aliases, "us").blockers.length);
});

test("the critic can veto an otherwise supported release-local match", async () => {
  const { review, assessment } = await propose(duet, witness, "uncertain", { critic: "conflict" });
  assert.equal(review?.verdict, "conflict");
  assert.deepEqual(assessment.blockers, []);
});

test("same producer and release with a different credited singer are not corroboration", async () => {
  await propose(duet, { ...witness, name: "Copper Loom Orbit (feat. Ash Vernier)" }, "uncertain");
});

test("the reverse is unsafe: an indexed producer cannot disambiguate a homonymous guest", async () => {
  const ambiguousVoice = song("Counterweight Glass (feat. Ochre Pulley)", ["軸受室"]);
  await propose(ambiguousVoice, cut(ambiguousVoice, "Lathe Unit"), "uncertain");
});

const trio = song("Velour Escapement (feat. 灰環)", ["Lathe Unit", "砂継"]);
test("translated guest and reversed joint billing preserve the voices", async () => {
  const correct = cut(trio, "Suna Splice & Lathe Unit", { name: "Velour Escapement (feat. Ash Vernier)" });
  await propose(trio, correct, "matched");
});

test("an unchanged producer and the same three names cannot hide swapped lead and guest", async () => {
  const swapped = cut(trio, "Ash Vernier & Lathe Unit", { name: "Velour Escapement (feat. Suna Splice)" });
  await propose(trio, swapped, "uncertain");
});

const ensemble = song("Needle Basin", ["漣刻団"]);
test("an indexed ensemble can use its one-word stage name", async () => {
  await propose(ensemble, cut(ensemble, "Rillmark"), "matched");
});

test("two separately indexed performers do not become an ensemble by compacting their names", async () => {
  await propose(ensemble, cut(ensemble, "Rill & Mark"), "uncertain");
});

const studio = song("Cloth Pendulum", ["Lathe Unit", "砂継"]);
const cover = cut(studio, "Lathe Unit & Suna Splice", { name: "Cloth Pendulum (Cover)" });
test("a requested cover project can put its version label on the album", () => {
  const project = { ...studio, albumName: "Kiln Postcards Cover Album" };
  const assessment = assessCandidate(project, { ...cover, albumName: project.albumName }, aliases, "us");
  assert.deepEqual(assessment.blockers, []);
  assert.equal(assessment.versionBasis, "cover_release");
});

test("even a 140 ms difference and both correct credits cannot turn a cover into the studio cut", async () => {
  await propose(studio, { ...cover, durationMs: 213780 }, "uncertain");
});

// A translated title and group billing require evidence on the requested track.
const solo = song("七灶回廊", ["Nacre Spindle"], "Fault Brass");
const groupCut = cut(solo, "Retort Caravan", { name: "Seven Kilns", discNumber: 1, trackNumber: 4 });
const row: ReleaseEntry = {
  source: "vocadb",
  albumId: 711,
  songId: 1804,
  disc: 1,
  track: 4,
  titles: ["七灶回廊", "Seven Kilns"],
  albums: ["Fault Brass"],
  albumGroups: [["Retort Caravan"]],
  albumArtists: [["Nacre Spindle"], ["Twill Finch"]],
  artists: [
    { artistId: 51, names: ["Nacre Spindle"], type: "Vocalist", roles: ["Vocalist"], roleMask: 512, support: false }
  ],
  durationSeconds: 214,
  songType: "Original"
};
function catalog(...entries: ReleaseEntry[]): AgentBatch {
  return { aliases, releases: new Map(), index: { byAlbum: new Map([["faultbrass", entries]]) } };
}

test("a track vocalist may map to the billed group across a documented title translation", async () => {
  const { assessment, review } = await propose(solo, groupCut, "matched", { batch: catalog(row) });
  assert.equal(assessment.artistIdentity.catalogCredit?.songId, row.songId);
  assert.equal(review?.verdict, "support");
});

const secondVoice = { ...row.artists[0], artistId: 52, names: ["Twill Finch"] };
const twoVoices = catalog({ ...row, artists: [...row.artists, secondVoice] });
test("both documented vocalists can jointly resolve a group credit", async () => {
  const pair = { ...solo, artists: ["Twill Finch", "Nacre Spindle"] };
  await propose(pair, groupCut, "matched", { batch: twoVoices });
});

test("one correctly credited singer is not the full duet behind a group credit", async () => {
  await propose(solo, groupCut, "uncertain", { batch: twoVoices });
});

test("a vocalist on the album but only on a neighboring track cannot stand in", async () => {
  const neighbor = { ...row, track: 5, songId: 1805, titles: ["Eight Kilns"], artists: [secondVoice] };
  await propose({ ...solo, artists: ["Twill Finch"] }, groupCut, "uncertain", { batch: catalog(row, neighbor) });
});

test("a singer's composer-only credit is not evidence they sang the group recording", async () => {
  const composer: ReleaseEntry["artists"][number] = { ...row.artists[0], roles: ["Composer"], roleMask: 4 };
  await propose(solo, groupCut, "uncertain", { batch: catalog({ ...row, artists: [composer] }) });
});

test("same title, album and duration but two different vocal takes leave group billing unresolved", async () => {
  const other = { ...row, track: 5, songId: 1805, artists: [secondVoice] };
  await propose(solo, { ...groupCut, trackNumber: undefined }, "uncertain", { batch: catalog(row, other) });
});

const genericRemix = { ...groupCut, name: "Seven Kilns (Remix)" };
test("omitted generic remix label is recoverable from the exact release slot", async () => {
  const { assessment, review } = await propose(solo, genericRemix, "matched", {
    batch: catalog({ ...row, songType: "Remix" })
  });
  assert.equal(assessment.versionBasis, "catalog_remix");
  assert.equal(review?.verdict, "support");
});

test("a remix elsewhere on the same release does not change an original slot into a remix", async () => {
  const other = { ...row, track: 5, songId: 1805, songType: "Remix", titles: ["Eight Kilns"] };
  await propose(solo, genericRemix, "uncertain", { batch: catalog(row, other) });
});

const castParts = ["咲硝 (CV:せりの)", "凪織 (CV:みさと)"];
const roles = song("硝窓の庭", [castParts.join(" & ")], "細糸劇場");
const cast = cut(roles, roles.artists[0], { storefront: "jp" });
const localized = { ...cast, storefront: "us", albumName: "Filament Stage", name: "Garden of Panes" };

test("two individually listed character–actor pairs survive a joined native display", () => {
  const assessment = assessCandidate({ ...roles, artists: castParts }, cast, aliases, "us");
  assert.deepEqual(assessment.blockers, []);
});

test("same ID and ISRC: a translated cast may be listed in reverse character order", async () => {
  const account = [{ ...localized, artistName: "Nagiori (CV:Misato) & Sakisho (CV:Serino)" }];
  const { accountId } = await propose(roles, cast, "matched", { account });
  assert.equal(accountId, cast.id);
});

test("same ID and ISRC: exchanging actors between characters is not localization", async () => {
  const account = [{ ...localized, artistName: "Nagiori (CV:Serino) & Sakisho (CV:Misato)" }];
  await propose(roles, cast, "uncertain", { account });
});

const remix = song("Thread Gauge (Knotwheel Remix)", ["Lathe Unit"]);
const master = cut(remix, "Lathe Unit", { storefront: "jp" });
const impostor = { ...master, storefront: "us", id: "870099", name: "Thread Gauge (Bobbinjaw Remix)" };
test("two explicitly different remixers cannot be reduced to the same version tag", () => {
  const assessment = assessCandidate(remix, impostor, aliases, "us");
  assert.ok(assessment.blockers.length, "the requested Knotwheel mix is not the Bobbinjaw mix");
});

test("a matching ID and mix name cannot repair a different ISRC in a lookup response", async () => {
  const account = [{ ...master, storefront: "us", isrc: "ZZQAV2500087" }];
  await propose(remix, master, "uncertain", { account });
});

test("a reused ISRC must not let the first wrong remix shadow the genuine account edition", async () => {
  const genuine = { ...master, storefront: "us", id: "870100" };
  const { accountId } = await propose(remix, master, "matched", { account: [impostor, genuine] });
  assert.equal(accountId, genuine.id);
});

// The batch contains raw catalog observations only. No refreshed snapshot means
// prepareAgentBatch does not load a release index from disk.
function edition(name: string, id: string, isrc: string, albumId: string) {
  const track = { ...song(name, ["Lathe Unit"], "PX77"), albumCoverUrl: "https://art.invalid/px77.png" };
  const candidate = cut(track, "Lathe Unit", {
    id,
    isrc,
    name: `${name} (Ver. PX77)`,
    durationMs: 215100,
    url: `https://music.apple.com/us/album/px77/${albumId}?i=${id}`
  });
  return { track, status: "ambiguous", candidates: [candidate] } satisfies AppleMatchResult;
}
for (const [label, isrc, albumId, expected] of [
  ["independent cut on the same pressing", "ZZQAV2500092", "710", "matched"],
  ["recycled recording code", "ZZQAV2500091", "710", "uncertain"],
  ["same album name on another pressing", "ZZQAV2500092", "711", "uncertain"]
] as const) {
  test(`album-wide PX77 suffix and timing offset: ${label}`, async () => {
    const first = edition("Lockstitch Compass", "91", "ZZQAV2500091", "710");
    const second = edition("Warp Sextant", "92", isrc, albumId);
    const batch = await prepareAgentBatch(
      [first, second],
      { groupByKey: new Map(), sources: [] },
      new AbortController().signal
    );
    const { assessment, review } = await propose(first.track, first.candidates[0], expected, { batch });
    if (expected === "matched") {
      assert.equal(assessment.versionBasis, "release_edition");
      assert.equal(review?.verdict, "support");
    }
  });
}
