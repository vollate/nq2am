import assert from "node:assert/strict";
import test from "node:test";
import { REVIEWED_ARTIST_ALIASES } from "../src/apple/artistAliases.js";
import { emptyArtistAliasSnapshot, runWithArtistAliasSnapshot } from "../src/apple/artistAliasIndex.js";
import { aliasKey, areApprovedArtistAliases } from "../src/apple/recordingMetadata.js";

test("reviewed Japanese credits match in both directions without a downloaded catalog", () => {
  runWithArtistAliasSnapshot(emptyArtistAliasSnapshot(), () => {
    for (const [credit, alias] of [
      ["高橋洋子", "Yoko Takahashi"],
      ["中島美嘉", "NAKASHIMA MIKA"],
      ["林原めぐみ", "Megumi Hayashibara"],
      ["雨宮天", "Sora Amamiya"],
      ["寿 美菜子", "Minako Kotobuki"],
      ["高田 憂希", "Takada Yuuki"],
      ["高田憂希", "Yūki Takada"],
      ["高田憂希", "Yuki Takada"],
      ["ヨルシカ", "Yorushika"],
      ["ずっと真夜中でいいのに", "ZUTOMAYO"],
      ["結束バンド", "Kessoku Band"],
      ["ピノキオピー", "PinocchioP"],
      ["ナユタン星人", "NayutalieN"],
      ["まふまふ", "Mafumafu"],
      ["ななひら", "Nanahira"],
      ["ダズビー", "DAZBEE"],
      ["다즈비", "Dazbee"],
      ["ダズビー", "다즈비"],
      ["まらしぃ", "marasy"],
      ["ラマーズP", "lamazeP"],
      ["かめりあ", "Camellia"],
      ["きくお", "Kikuo"],
      ["いよわ", "Iyowa"],
      ["無力P", "Powerless"],
      ["三浦透子", "Toko Miura"],
      ["天宮みや", "Miya Amamiya"],
      ["くろくも", "KUROKUMO"],
      ["花譜", "KAF"],
      ["+α/あるふぁきゅん。", "Alfakyun"],
      ["可不", "KAFU"],
      ["をとは", "Wotoha"],
      ["棗いつき", "Itsuki Natsume"],
      ["光吉猛修", "Takenobu Mitsuyoshi"],
      ["春茶", "Harutya"],
      ["眞白桃々", "Momo Mashiro"],
      ["25時、ナイトコードで。", "Nightcord at 25:00"],
      ["ゆある", "Yuaru"],
      ["ねんね", "Nenne"],
      ["式部めぐり", "Shikibu Meguri"],
      ["ローラーガール", "Roller Girl"],
      ["浅場佳苗", "Kanae Asaba"],
      ["森羅万象", "Shinrabansho"],
      ["Risa Yuzuki", "Yuzuki Risa"],
      ["柚木梨沙", "Risa Yuzuki"]
    ] as const) {
      assert.ok(areApprovedArtistAliases(credit, alias), `${credit} → ${alias}`);
      assert.ok(areApprovedArtistAliases(alias, credit), `${alias} → ${credit}`);
    }
  });
});

test("reviewed credits do not equate performers with characters or partial names", () => {
  runWithArtistAliasSnapshot(emptyArtistAliasSnapshot(), () => {
    assert.equal(areApprovedArtistAliases("小糸侑", "Yuuki Takada"), false);
    assert.equal(areApprovedArtistAliases("七海燈子", "Minako Kotobuki"), false);
    assert.equal(areApprovedArtistAliases("雨宮天", "Sora"), false);
    assert.equal(areApprovedArtistAliases("かめりあ", "EDP"), false);
    assert.equal(areApprovedArtistAliases("きくお", "Kikuo feat. si_ku"), false);
    assert.equal(areApprovedArtistAliases("高橋洋子", "Takahashi"), false);
    assert.equal(areApprovedArtistAliases("可不", "KAF"), false);
    assert.equal(areApprovedArtistAliases("花譜", "KAFU"), false);
    assert.equal(areApprovedArtistAliases("Sana", "鎖那"), false);
    assert.equal(areApprovedArtistAliases("Shion", "Shion Lee"), false);
    assert.equal(areApprovedArtistAliases("North East", "East North"), false);
  });
});

test("normalized reviewed names belong to only one artist group", () => {
  const seen = new Set<string>();
  for (const group of REVIEWED_ARTIST_ALIASES) {
    for (const key of new Set(group.map(aliasKey))) {
      assert.ok(!seen.has(key), `Conflicting reviewed alias: ${key}`);
      seen.add(key);
    }
  }
});
