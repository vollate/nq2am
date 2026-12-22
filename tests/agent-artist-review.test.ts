import assert from "node:assert/strict";
import test from "node:test";
import { reviewArtists } from "../server/agent/artistReview.js";
import { assessCandidate } from "../server/agent/assessment.js";
import { lookupAliases } from "../server/agent/tools.js";
import { emptyArtistAliasSnapshot, snapshotFromCatalogFile } from "../src/apple/artistAliasIndex.js";
import { aliasKey } from "../src/apple/recordingMetadata.js";
import type { AppleCandidate, NormalizedTrack } from "../src/types.js";

function snapshot(groups: string[][]) {
  return snapshotFromCatalogFile(
    { version: 1, refreshedAt: "fixture", sources: [], groups: groups.map((g) => g.map(aliasKey)) },
    true
  );
}

const groups = [
  ["Red Tern", "Copper Wing"],
  ["Glass Kite", "Glass North"],
  ["Glass Kite", "Glass South"],
  ["晨雾", "Mist Union"],
  ["Mist Union", "Low Cloud"],
  ["星砂", "Star Sand"],
  ["+λ/雨点。", "Drop Chorus"],
  ["+λ/雨点。", "Delta Drop"]
];
const aliases = snapshot(groups);
const track: NormalizedTrack = {
  originalName: "Lantern Drift",
  artists: ["Glass Kite", "星砂"],
  albumName: "A Hollow Prism",
  durationMs: 173000,
  source: { provider: "netease", raw: {} }
};
const apple: AppleCandidate = {
  name: "Lantern Drift (feat. Star Sand)",
  artistName: "Glass Kite",
  albumName: "A Hollow Prism - EP",
  durationMs: 173032,
  score: 0,
  id: "fixture"
};
const review = (source: Partial<NormalizedTrack> = {}, candidate: Partial<AppleCandidate> = {}, index = aliases) =>
  reviewArtists({ ...track, ...source }, { ...apple, ...candidate }, index);

test("a uniquely credited voice corroborates an exact homonym, not a global alias", () => {
  const result = review();
  assert.ok(result?.anchors.some((anchor) => anchor.includes("星砂")));
  assert.deepEqual(result?.pairs, [
    { source: "Glass Kite", candidate: "Glass Kite", basis: "anchored_name" },
    { source: "星砂", candidate: "Star Sand", basis: "snapshot_alias" }
  ]);
  const assessed = assessCandidate(track, { ...apple, isrc: "ZZZZZ0000001" }, aliases, "us");
  assert.deepEqual(assessed.artistIdentity.pairs, result?.pairs);
  assert.deepEqual(assessed.artistIdentity.anchors, result?.anchors);
  assert.deepEqual(assessed.blockers, []);
  assert.equal(aliases.groupByKey.has("glasskite"), false);
  assert.equal(lookupAliases(["Glass Kite"], aliases).results[0].status, "ambiguous");
});

test("strict self-titled singles allow the Apple title to repeat the whole guest clause", () => {
  const result = review(
    { artists: ["Glass Kite", "星砂", "晨雾"], albumName: track.originalName },
    {
      name: "Lantern Drift [feat. Star Sand & Mist Union]",
      albumName: "Lantern Drift [feat. Star Sand & Mist Union] - Single"
    }
  );
  assert.deepEqual(
    result?.pairs.map((p) => p.basis),
    ["anchored_name", "snapshot_alias", "anchored_alias"]
  );
  assert.equal(
    review({ albumName: track.originalName }, { albumName: "Lantern Drift (feat. Someone Else) - Single" }),
    undefined
  );
  assert.equal(review({ albumName: track.originalName }, { albumName: "A Hollow Prism - Single" }), undefined);
});

test("an explicitly named unambiguous guest can corroborate a principal on a self-titled single", () => {
  const originalName = "Lantern Drift (feat.星砂)";
  const name = "Lantern Drift (feat. 星砂)";
  const result = review({ originalName, albumName: originalName }, { name, albumName: `${name} - Single` });
  assert.deepEqual(
    result?.pairs.map((p) => p.basis),
    ["anchored_name", "normalized_name"]
  );
});

test("joint display + repeated title guests cover every performer once, preserving symbolic stage names", () => {
  const originalName = "Lantern Drift （feat. +λ/雨点。、星砂）";
  const name = "Lantern Drift (feat. +λ/雨点。 & Star Sand)";
  for (const join of ["×", " vs. ", " x ", " ＆ ", ", "]) {
    const result = review(
      { originalName, artists: ["Glass Kite", "Red Tern", "+λ/雨点。", "星砂"], albumName: originalName },
      { name, artistName: `Copper Wing${join}Glass Kite`, albumName: `${name} - Single` }
    );
    assert.deepEqual(
      result?.pairs.map((p) => [p.source, aliasKey(p.candidate), p.basis]),
      [
        ["Glass Kite", "glasskite", "anchored_name"],
        ["Red Tern", "copperwing", "snapshot_alias"],
        ["+λ/雨点。", "λ雨点", "anchored_name"],
        ["星砂", "starsand", "snapshot_alias"]
      ]
    );
  }
});

test("explicit guests can appear only in the source title or on the Apple display", () => {
  const source = { originalName: "Lantern Drift ft.星砂", artists: ["Glass Kite"] };
  for (const artistName of ["Glass Kite feat. Star Sand", "Glass Kite & Star Sand", "Glass Kite (with Star Sand)"]) {
    assert.equal(review(source, { artistName, name: track.originalName })?.pairs.length, 2);
  }
  assert.equal(review(source, { name: track.originalName }), undefined);
  assert.equal(review(source, { name: "Lantern Drift (feat. Another Singer)" }), undefined);
});

test("reverse intersection beyond the lookup limit works; a second shared group anywhere vetoes it", () => {
  const spread = Array.from({ length: 14 }, (_, i) => ["Drift Mask", `Distant Voice ${i}`]);
  const common = [...groups, ...spread, ["Drift Mask", "雨幕", "Far Voice"]];
  const index = snapshot(common);
  const source = { artists: ["Red Tern", "雨幕"] };
  const candidate = { name: "Lantern Drift (feat. Drift Mask)", artistName: "Red Tern" };
  assert.equal(lookupAliases(["Drift Mask"], index).results[0].truncated, true);
  assert.equal(review(source, candidate, index)?.pairs[1].basis, "anchored_alias");
  // High fan-out keeps these two entities distinct in the snapshot builder.
  const duplicate = snapshot([...common, ["Drift Mask", "雨幕", "Near Voice"]]);
  assert.equal(duplicate.groupsByKey?.get("雨幕")?.length, 2);
  assert.equal(review(source, candidate, duplicate), undefined);
});

test("a unique intersection between rare spellings needs an independent album to stand alone", () => {
  const index = snapshot([...groups, ["晨雾", "Fog Lantern"]]);
  const source = { artists: ["晨雾"] };
  const candidate = { artistName: "Mist Union", name: track.originalName };
  const result = review(source, candidate, index);
  assert.equal(result?.pairs[0].basis, "anchored_alias");
  assert.ok(result?.anchors.some((a) => a.includes("album")));
  assert.equal(
    review(
      { ...source, albumName: track.originalName },
      { ...candidate, albumName: `${track.originalName} - Single` },
      index
    ),
    undefined
  );
  const common = snapshot([...groups, ...Array.from({ length: 10 }, (_, n) => ["Mist Union", `Other ${n}`])]);
  assert.equal(review(source, candidate, common), undefined);
  assert.equal(review(source, { ...candidate, artistName: "Star Sand" }, index), undefined);
});

test("ambiguous aliases stay unsafe without release evidence; the lookup itself remains ambiguous", () => {
  const source = { ...track, artists: ["Mist Union"], albumName: undefined };
  const candidate = { ...apple, name: track.originalName, artistName: "晨雾", albumName: undefined };
  assert.equal(reviewArtists(source, candidate, aliases), undefined);
  assert.equal(assessCandidate(source, candidate, aliases, "us").artistIdentity.status, "ambiguous");
  assert.equal(lookupAliases(["Mist Union"], aliases).results[0].status, "ambiguous");
  assert.equal(review({}, {}, emptyArtistAliasSnapshot()), undefined);
  assert.equal(review({}, {}, { ...aliases, groupsByKey: undefined }), undefined);
  assert.equal(review({ artists: ["Red Tern", "星砂"] }, { artistName: "Copper Wing" }), undefined);
});

test("no same-name shortcut, circular witnesses, compact spelling collisions or producer-only authorization", () => {
  assert.equal(review({ artists: ["Glass Kite"] }, { name: track.originalName }), undefined);
  assert.equal(review({}, { artistName: "Glass-Kite" }), undefined);
  assert.equal(
    review({ artists: ["Glass Kite", "+λ/雨点。"] }, { name: "Lantern Drift (feat. +λ/雨点。)" }),
    undefined
  );
  assert.equal(
    review({ artists: ["Glass Kite", "Glass North"] }, { name: "Lantern Drift (feat. Glass North)" }),
    undefined
  );
  for (const producer of ["Unindexed Maker", "Red Tern"]) {
    assert.equal(
      review({ artists: [producer, "Glass Kite"] }, { artistName: producer, name: "Lantern Drift (feat. Glass Kite)" }),
      undefined
    );
  }
});

test("a guest cannot stand in for a principal; no missing, duplicated, substituted or extra credits", () => {
  const guest = "Lantern Drift (feat. Star Sand)";
  assert.equal(review({}, { artistName: "Unknown Band" }), undefined);
  assert.equal(review({ artists: ["Other Band", "星砂"] }, { artistName: "Glass Kite" }), undefined);
  assert.equal(review({ artists: ["Glass Kite", "星砂", "Third Voice"] }), undefined);
  assert.equal(review({ artists: ["Glass Kite", "Glass Kite", "星砂"] }), undefined);
  assert.equal(review({}, { artistName: "Glass Kite × Guest" }), undefined);
  assert.equal(review({}, { name: "Lantern Drift (feat. Star Sand / Unexpected)" }), undefined);
  assert.equal(review({}, { name: "Lantern Drift (feat. Copper Wing)" }), undefined);
  assert.equal(review({ artists: ["Glass Kite"] }), undefined);
  assert.equal(review({ artists: ["Glass Kite & 星砂"] }), undefined);
  assert.equal(
    review(
      { originalName: guest, artists: ["Glass Kite"] },
      { artistName: "Star Sand", name: "Lantern Drift (feat. Glass Kite)" }
    ),
    undefined
  );
  assert.equal(review({ artists: [] }), undefined);
  assert.equal(
    review(
      { artists: ["Glass Kite", "Red Tern"], originalName: guest },
      { artistName: "Glass Kite & Star Sand", name: "Lantern Drift (feat. Red Tern)" }
    ),
    undefined
  );
});

test("unparsed guest labels and incidental 'with' in a title cannot produce a witness", () => {
  const originalName = "Lantern Drift With Star Sand";
  assert.equal(review({ artists: ["Glass Kite"], originalName }, { name: originalName }), undefined);
  for (const suffix of ["(feat.)", "(feat: Other)", "(feat. Other (CV: Another))"]) {
    assert.equal(review({}, { artistName: "Glass Kite & Star Sand", name: `Lantern Drift ${suffix}` }), undefined);
  }
});

test("reject missing, weak or conflicting recording evidence even with a perfect lineup", () => {
  for (const durationMs of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 175000]) {
    assert.equal(review({ durationMs }), undefined);
    assert.equal(review({}, { durationMs }), undefined);
  }
  for (const albumName of [undefined, "", "  ", "---", "Unrelated Album", "A Hollow Prism - Continuous Mix"]) {
    assert.equal(review({ albumName }), undefined);
    assert.equal(review({}, { albumName }), undefined);
  }
  assert.equal(review({ albumName: "" }, { albumName: "" }), undefined);
  assert.equal(review({ albumName: "A Hollow Prism - Single" }), undefined);
  assert.equal(review({}, { name: "Lantern Gift (feat. Star Sand)" }), undefined);
  for (const label of ["Cover", "Live", "Remix", "伴奏", "off vocal", "Singer Ver.", "Radio Edit", "Medley"]) {
    assert.equal(review({}, { name: `${apple.name} (${label})` }), undefined);
    assert.equal(review({ originalName: `${track.originalName} (${label})` }), undefined);
  }
  for (const label of ["Cover", "Live", "Remix", "伴奏"]) {
    assert.equal(
      review({ originalName: `${track.originalName} (${label})` }, { name: `${apple.name} (${label})` }),
      undefined
    );
  }
});
