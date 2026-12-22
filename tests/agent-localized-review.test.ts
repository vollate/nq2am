import assert from "node:assert/strict";
import test from "node:test";
import { reviewLocalizedMapping } from "../server/agent/localizedReview.js";
import {
  emptyArtistAliasSnapshot,
  runWithArtistAliasSnapshot,
  snapshotFromCatalogFile
} from "../src/apple/artistAliasIndex.js";
import { aliasKey } from "../src/apple/recordingMetadata.js";
import type { AppleCandidate } from "../src/types.js";

function snapshot(groups: string[][], reverse = true) {
  return snapshotFromCatalogFile(
    { version: 1, sources: [], refreshedAt: "2026-01-01", groups: groups.map((group) => group.map(aliasKey)) },
    reverse
  );
}
const empty = emptyArtistAliasSnapshot();
const jp: AppleCandidate = {
  id: "1234567890",
  isrc: "JPZ9A2412345",
  durationMs: 180123,
  releaseDate: "2024-02-29",
  storefront: "jp",
  name: "空の標",
  artistName: "Velvet Room",
  score: 0.9
};
const tr: AppleCandidate = { ...jp, storefront: "tr", name: "Sky Sign" };
const review = (a: Partial<AppleCandidate>, b: Partial<AppleCandidate>, aliases = empty) =>
  reviewLocalizedMapping({ ...jp, ...a }, { ...tr, ...b }, aliases);
const guests = (a: string, b: string, aliases = empty) =>
  review({ name: `空の標 (feat. ${a})` }, { name: `Sky Sign (feat. ${b})` }, aliases);

test("a real, identical catalog entry is required, including calendar date and positive millisecond timing", () => {
  assert.equal(review({}, {}), true);
  assert.equal(review({}, { storefront: "gb" }), true);
  for (const changed of [
    { id: "9876543210" },
    { isrc: "JPZ9A2412346" },
    { durationMs: 180124 },
    { releaseDate: "2024-03-01" }
  ]) {
    assert.equal(review({}, changed), false);
    assert.equal(review(changed, {}), false);
  }
  for (const missing of [
    { id: "" },
    { id: " " },
    { isrc: undefined },
    { isrc: "JP123" },
    { isrc: "JPZ9A24ABC45" },
    { isrc: jp.isrc?.toLowerCase() },
    { durationMs: undefined },
    { durationMs: 0 },
    { durationMs: -1 },
    { durationMs: 12.3 },
    { durationMs: Infinity },
    { releaseDate: undefined },
    { releaseDate: "2024" },
    { releaseDate: "2023-02-29" },
    { releaseDate: "2024-13-01" },
    { name: "" },
    { artistName: "  " }
  ])
    assert.equal(review(missing, missing), false, JSON.stringify(missing));
});

test("localization must be visible, directional and supported independently for each differing field", () => {
  for (const storefront of [undefined, "", "jp", "JP", "turkey"]) assert.equal(review({}, { storefront }), false);
  for (const storefront of [undefined, "us", "kr"]) assert.equal(review({ storefront }, {}), false);
  assert.equal(review({}, { name: jp.name }), false);
  assert.equal(review({ name: tr.name }, {}), false);
  assert.equal(review({}, { name: "違う曲" }), false);
  assert.equal(review({}, { name: "하늘" }), false);
  assert.equal(review({ name: "Title A", artistName: "ひかり" }, { name: "Title B", artistName: "Hikari" }), false);
  assert.equal(review({ artistName: "花見坂" }, { artistName: "Arbitrary Artist" }), false);
  assert.equal(review({ artistName: "Act One" }, { artistName: "Act Two" }), false);
  assert.equal(review({ name: "Echo (feat. なずな)" }, { name: "Echo feat.Nazuna" }), true);
  assert.equal(review({ name: "Echo feat: なずな" }, { name: "Echo feat: Another" }), false);
  assert.equal(review({ name: "空の標 - Vocal: なずな" }, { name: "Sky Sign - Vocal: Another" }), false);
  assert.equal(review({ name: "Echo", artistName: "すみれ" }, { name: "Echo", artistName: "Sumire" }), true);
});

test("use only the provided snapshot; unique forward groups work without a reverse index", () => {
  const names = [["星白", "Starlace"]];
  const aliases = snapshot(names, false);
  const before = new Map(aliases.groupByKey);
  assert.equal(guests("星白", "Starlace", aliases), true);
  assert.equal(guests("星白", "Other Singer", aliases), false);
  assert.equal(
    runWithArtistAliasSnapshot(aliases, () => guests("星白", "Starlace")),
    false
  );
  assert.deepEqual(aliases.groupByKey, before);
  assert.equal(
    guests(
      "星白",
      "Starlace",
      snapshot([
        ["星白", "Shared"],
        ["Shared", "Starlace"]
      ])
    ),
    false
  );
});

test("a contested display name needs a unique common entity and an independent credit", () => {
  const aliases = snapshot([
    ["星白", "Starlace"],
    ["月影", "Starlace"],
    ["月影", "Moonbeam"]
  ]);
  assert.equal(review({ artistName: "星白" }, { artistName: "Starlace" }, aliases), false);
  assert.equal(guests("星白", "Starlace", aliases), true);
  assert.equal(guests("星白", "Moonbeam", aliases), false);
  assert.equal(guests("月影", "Starlace", aliases), false); // homonyms on both ends, no reading
  const short = snapshot([
    ["夜音", "Ai"],
    ["朝音", "Ai"]
  ]);
  assert.equal(guests("夜音", "Ai", short), false);
  assert.equal(review({ artistName: "Q & 星白" }, { artistName: "Q & Starlace" }, aliases), false);
});

test("duplicate catalog rows for a common spelling require unanimity and two distinct anchor credits", () => {
  const groups = [
    ["霧灯", "Eira"],
    ["霧灯", "Eira", "えいら"],
    ...Array.from({ length: 14 }, (_, i) => [`他人${i}`, "Eira"])
  ];
  const aliases = snapshot(groups);
  assert.equal(aliases.groupsByKey?.get(aliasKey("霧灯"))?.length, 2);
  assert.equal(guests("霧灯", "Eira", aliases), false);
  assert.equal(guests("霧灯 & Sunspell", "Sunspell & Eira", aliases), true);
  assert.equal(guests("霧灯 & Velvet Room", "Velvet Room & Eira", aliases), false);
  assert.equal(guests("霧灯 & Sunspell", "Sunspell & Eira", snapshot([...groups, ["霧灯", "Elsewhere"]])), false);
});

test("complete kana transcription handles digraphs and geminates, not near misses, short names or collisions", () => {
  for (const [kana, spelling] of [
    ["なずな", "Nazuna"],
    ["シズク", "Shizuku"],
    ["きょうか", "Kyouka"],
    ["まっちゃこ", "Matchako"],
    ["みっくす", "Mikkusu"],
    ["リューナ", "Ryuuna"]
  ])
    assert.equal(guests(kana, spelling), true, kana);
  for (const [kana, spelling] of [
    ["なずな", "Nazumi"],
    ["しずく", "Shizuka"],
    ["まっちゃこ", "Machako"],
    ["きょうか", "Kyoka"],
    ["みか", "Mika"],
    ["あい", "Ai"],
    ["空なずな", "Soranazuna"],
    ["空なずな", "Othernazuna"]
  ])
    assert.equal(guests(kana, spelling), false, kana);
  // Even a perfect romanization must not bridge two indexed, unrelated performers.
  const collision = snapshot([
    ["かすみ", "Mist Singer"],
    ["Kasumi", "別の人"]
  ]);
  assert.equal(guests("かすみ", "Kasumi", collision), false);
});

test("a long-vowel contraction only corroborates a directly indexed pair with an independent anchor", () => {
  const aliases = snapshot([
    ["ゆうな", "Yuna"],
    ["ゆうな", "Different"],
    ["別人", "Yuna"]
  ]);
  const a = { artistName: "ゆうな" };
  const b = { artistName: "Yuna" };
  assert.equal(review(a, b, aliases), false);
  assert.equal(review({ ...a, name: "空の標 (feat. しずく)" }, { ...b, name: "Sky Sign feat.Shizuku" }, aliases), true);
  assert.equal(guests("ゆうな", "Yuna"), false);
});

test("name order and mixed scripts require complete indexed evidence, not surname or kana suffix guesses", () => {
  const names = [["森野蒼香", "Morino Aoka"]];
  assert.equal(guests("森野蒼香", "Aoka Morino", snapshot(names)), true);
  assert.equal(guests("森野蒼香", "Other Morino", snapshot(names)), false);
  assert.equal(guests("森野蒼香", "Aoka Morino", snapshot([...names, ["別人", "Aoka Morino"]])), false);
  const parts = snapshot([
    ["霧", "Kiri"],
    ["かすみ", "Kasumi"]
  ]);
  const a = { artistName: "Velvet Room×霧かすみ" };
  const b = { artistName: "Velvet Room & KiriKasumi" };
  assert.equal(review(a, b, parts), true);
  assert.equal(review(a, b, snapshot([["かすみ", "Kasumi"]])), false);
  assert.equal(review(a, { artistName: "Velvet Room & FakeKasumi" }, parts), false);
  assert.equal(review({ artistName: "霧かすみ" }, { artistName: "KiriKasumi" }, parts), false);
});

test("a forced one-to-one assignment is order-independent; no reuse, arbitrary ties or role swaps", () => {
  const aliases = snapshot([
    ["星白", "Starlace", "Moonbeam"],
    ["月影", "Moonbeam"]
  ]);
  assert.equal(guests("星白/月影", "Moonbeam & Starlace", aliases), true);
  assert.equal(guests("星白 & 月影", "Starlace & Unrelated", aliases), false);
  assert.equal(guests("星白 & 月影", "Moonbeam & Moonbeam", aliases), false);
  assert.equal(guests("星白 & 月影", "Moonbeam", aliases), false);
  assert.equal(guests("星白 & 星白", "Starlace", aliases), false);
  assert.equal(
    guests("星白 & 月影", "Moonbeam & Starlace", snapshot([["星白", "月影", "Starlace", "Moonbeam"]])),
    false
  );
  assert.equal(
    review({ name: "空の標 (feat. こはる)" }, { artistName: "Koharu", name: "Sky Sign (feat. Velvet Room)" }),
    false
  );
  assert.equal(guests("星白", "Velvet Room", snapshot([["星白", "Velvet Room"]])), false);
  assert.equal(review({ name: "空の標 (feat. こはる)" }, {}), false);
  assert.equal(review({}, { name: "Sky Sign (feat. Koharu)" }), false);
});

test("a joint byline cannot lose a performer, including punctuation-key collisions", () => {
  const collision = snapshot([["朝夜", "Sunset"]]);
  for (const separator of [" & ", "×", " x ", " vs. ", "、", "・", "/", "+", ", "]) {
    const artistName = `Velvet Room${separator}しずく`;
    assert.equal(review({ artistName }, { artistName: "Shizuku & Velvet Room" }), true, separator);
    assert.equal(review({ artistName }, {}), false, separator);
    assert.equal(review({ artistName }, { artistName: "Velvet Room & Wrong Singer" }), false, separator);
    assert.equal(review({ artistName: `朝${separator}夜` }, { artistName: "Sunset" }, collision), false, separator);
  }
  assert.equal(guests("+朝/夜", "Sunset", collision), false);
  assert.equal(guests("+β/こもれび", "Sunscatter", snapshot([["+β/こもれび", "Sunscatter"]])), true);
});

test("voice actors stay attached to their characters even in a nested featured credit", () => {
  const aliases = snapshot([
    ["紗羽", "Sawa"],
    ["美砂", "Misa"],
    ["紗羽(CV:こはる)", "Sawa (CV:Wrong)"]
  ]);
  const a = { artistName: "紗羽（CV:こはる） & 美砂(CV.ひかり)" };
  assert.equal(review(a, { artistName: "Misa (CV:Hikari), Sawa (Cv.Koharu)" }, aliases), true);
  assert.equal(review(a, { artistName: "Sawa (CV:Hikari), Misa (CV:Koharu)" }, aliases), false);
  assert.equal(guests("紗羽(CV:こはる)", "Sawa (CV.Koharu)", aliases), true);
  for (const b of ["Sawa", "Sawa (CV:Wrong)", "Sawa (CV:Hikari)", "Misa (CV:Koharu)"])
    assert.equal(guests("紗羽(CV:こはる)", b, aliases), false, b);
});

test("a localized title cannot conceal a different version, edit, continuous mix or content rating", () => {
  for (const version of ["Live", "Cover", "Instrumental", "TV Size", "Radio Edit", "Band Ver.", "Remix", "Sped Up"])
    assert.equal(review({}, { name: `Sky Sign (${version})` }), false, version);
  assert.equal(review({}, { name: "Sky Sign (Ver.)" }), false);
  assert.equal(review({ name: "空の標 (ピアノ Ver.)" }, { name: "Sky Sign (Piano Ver.)" }), true);
  assert.equal(review({ name: "空の標 (Piano Ver.)" }, { name: "Sky Sign (Band Ver.)" }), false);
  assert.equal(review({ name: "空の標 (Red Remix)" }, { name: "Sky Sign (Blue Remix)" }), false);
  assert.equal(review({ name: "空の標 (2020 Remaster)" }, { name: "Sky Sign (2023 Remaster)" }), false);
  assert.equal(review({ albumName: "星空 ノンストップミックス" }, { albumName: "Sky Sign" }), false);
  assert.equal(review({ contentRating: "clean" }, { contentRating: "explicit" }), false);
});
