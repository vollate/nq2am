import assert from "node:assert/strict";
import test from "node:test";
import type { AppleApiSession, AppleSong } from "../src/apple/api.js";
import { detectStorefrontForTrack, matchAppleMusic } from "../src/apple/matcher.js";
import { appleQueryCacheKey, buildAppleQueryPlan, queryPlanForTrack } from "../src/apple/retrieval.js";
import { type NormalizedTrack, DEFAULT_MATCH_PREFERENCES as prefs } from "../src/types.js";

function track(originalName: string, ...artists: string[]): NormalizedTrack {
  return { originalName, artists, durationMs: 180_000, source: { provider: "netease", raw: {} } };
}

function plan(source: NormalizedTrack, account = "us", options = prefs) {
  return queryPlanForTrack(source, account, options, detectStorefrontForTrack);
}

test("NetEase known Japanese credits prefer JP without discarding CN or the account fallback", () => {
  for (const source of [
    track("hectopascal", "寿美菜子", "高田 憂希"),
    track("感電", "米津玄师"),
    track("花火", "寿美菜子 / 高田憂希"),
    track("夜明", "Kenshi Yonezu"),
    track("花火", "花譜"),
    track("Lost Desire", "無力P", "Sennzai"),
    track("夏夜", "浅場佳苗"),
    track("炎", "LiSA"),
    track("夢", "高桥李依")
  ]) {
    assert.equal(detectStorefrontForTrack(source, "source"), "jp");
    const queries = plan(source);
    assert.deepEqual([...new Set(queries.map((q) => q.storefront))], ["jp", "cn", "us"]);
    assert.ok(queries.every((q) => q.fallback === (q.storefront === "us")));
    assert.deepEqual(
      queries.filter((q) => q.required),
      [queries[0]]
    );
  }
});

test("Chinese, unknown Han, QQ and mixed-script searches retain their routing", () => {
  for (const source of [
    track("七里香", "周杰伦"),
    track("米津玄師", "周杰伦"),
    track("炎", "未知歌手"),
    track("夜曲", "米津玄師翻唱團"),
    track("春・秋", "陳奕迅"),
    { ...track("炎", "LiSA"), source: { provider: "qq" as const, raw: {} } }
  ]) {
    const queries = plan(source);
    assert.deepEqual([...new Set(queries.map((q) => q.storefront))], ["cn", "jp", "us"]);
    assert.equal(queries[0].term, `${source.originalName} ${source.artists[0]}`);
  }
  assert.equal(detectStorefrontForTrack(track("Hello", "Artist"), "source"), undefined);
  assert.equal(detectStorefrontForTrack(track("七里香", "周杰伦"), "text"), "jp");
  assert.equal(detectStorefrontForTrack(track("ﾕﾒ", "Artist"), "source"), "jp");
  assert.equal(detectStorefrontForTrack(track("봄날 ゆめ", "米津玄師"), "source"), "kr");
  assert.deepEqual([...new Set(plan(track("ゆめ", "米津玄師")).map((q) => q.storefront))], ["jp", "us"]);
});

test("native opt-out, text mode and overlapping storefronts do not open extra searches", () => {
  const source = track("花火", "米津玄師");
  const disabled = queryPlanForTrack(source, "gb", { ...prefs, nativeSearch: false }, () => assert.fail("disabled"));
  assert.ok(disabled.length > 0 && disabled.every((q) => q.storefront === "gb" && !q.fallback));
  assert.ok(!plan(source, "us", { ...prefs, cjkDetection: "text" }).some((q) => q.storefront === "cn"));
  for (const account of ["cn", "jp"]) {
    const queries = plan(source, account);
    assert.deepEqual([...new Set(queries.map((q) => q.storefront))], ["jp", "cn"]);
    assert.ok(queries.every((q) => q.fallback === (account === "cn" && q.storefront === "cn")));
  }
});

test("JP variants keep the cleaned source first, use one reviewed spelling and skip repeated album text", () => {
  const source = { ...track("Lemon (Live)", "米津玄師"), albumName: "Ｌｅｍｏｎ" };
  const queries = plan(source).filter((q) => q.storefront === "jp");
  assert.deepEqual(
    queries.map((q) => q.term),
    ["lemon 米津玄師", "lemon Kenshi Yonezu", "Lemon (Live) 米津玄師", "lemon"]
  );
  assert.equal(queries[0].variant, "original_primary_artist");
  assert.equal(queries[1].variant, "base_primary_artist");
  assert.ok(plan(track("夢", "Kenshi Yonezu")).some((q) => q.storefront === "jp" && q.term === "夢 米津玄師"));
});

test("JP expansion stays within the pass budget and preserves source credits and fallback slots", () => {
  const source = { ...track("花火 (Live)", "米津玄師", "Guest", "Guest", "Another"), albumName: "Album" };
  const full = plan(source);
  assert.equal(full.length, 8);
  assert.ok(full.some((q) => q.term === "花火 Guest"));
  assert.ok(full.some((q) => q.term === "花火 Album"));
  assert.ok(full.some((q) => q.term === "花火 (Live) 米津玄師"));
  for (const maxPasses of [1, 2, 3, 8]) {
    const queries = buildAppleQueryPlan(source, {
      primaryStorefront: "jp",
      extraNativeStorefronts: ["cn", "CN", "jp", "US"],
      accountStorefront: "us",
      maxPasses
    });
    assert.equal(queries.length, maxPasses);
    assert.equal(new Set(queries.map((q) => appleQueryCacheKey(q.term, q.storefront))).size, queries.length);
    assert.equal(queries[0].storefront, "jp");
    if (maxPasses >= 2) assert.equal(queries.at(-1)?.storefront, "us");
    if (maxPasses >= 3) assert.ok(queries.some((q) => q.storefront === "cn"));
  }
});

function song(id: string, name: string, artistName: string): AppleSong {
  return {
    id,
    type: "songs",
    attributes: {
      name,
      artistName,
      albumName: "Album",
      durationInMillis: 180_000,
      isrc: `JPABC230000${id === "live" ? 2 : 1}`
    }
  };
}

async function match(source: NormalizedTrack, search: AppleApiSession["search"]) {
  const unexpected = async () => assert.fail("unexpected account operation");
  const accounts = new Map<string, AppleSong>();
  const report = await matchAppleMusic(
    { provider: "netease", tracks: [source], raw: {} },
    { ...prefs, storefront: "us" },
    undefined,
    {
      logger: () => {},
      sessionFactory: async () => ({
        search: async (...args) => {
          const songs = await search(...args);
          for (const hit of songs) if (hit.attributes.isrc) accounts.set(hit.attributes.isrc, hit);
          return songs;
        },
        songsByIsrc: async (isrc, store) => {
          assert.equal(store, "us");
          const hit = accounts.get(isrc);
          return hit ? [{ ...hit, id: `local-${hit.id}` }] : [];
        },
        getStorefront: unexpected,
        createPlaylist: unexpected,
        getStats: () => ({ requestCount: 0, retryCount: 0 }),
        close: async () => {}
      })
    }
  );
  return report.results[0];
}

test("an unrecognized Han credit gets the precise JP pass second, without changing a CN first-hit", async () => {
  const source = { ...track("夜曲", "歌手"), albumName: "作品集" };
  for (const winner of ["cn", "jp"]) {
    const calls: string[] = [];
    const result = await match(source, async (term, store) => {
      calls.push(`${store}:${term}`);
      return store === winner ? [song("hit", "夜曲", "歌手")] : [];
    });
    assert.deepEqual(calls, winner === "cn" ? ["cn:夜曲 歌手"] : ["cn:夜曲 歌手", "jp:夜曲 歌手"]);
    assert.equal(result.selectedId, "hit");
    assert.equal(result.candidates?.[0].provenance?.[0].queryId, `q${calls.length}`);
  }
  const jpAccount = plan(source, "jp");
  assert.equal(jpAccount[1].storefront, "cn");
  assert.ok(jpAccount.filter((q) => q.storefront === "jp").every((q) => q.fallback));
});

test("a JP alias can retrieve the recording after a wrong version without changing source evidence", async () => {
  const calls: string[] = [];
  const result = await match({ ...track("Lemon", "米津玄師"), albumName: "レモン" }, async (term, store) => {
    calls.push(`${store}:${term}`);
    return term === "lemon Kenshi Yonezu"
      ? [song("studio", "Lemon", "Kenshi Yonezu")]
      : [song("live", "Lemon (Live)", "米津玄師")];
  });
  assert.deepEqual(calls, ["jp:lemon 米津玄師", "jp:lemon Kenshi Yonezu"]);
  assert.equal(result.selectedId, "studio");
  assert.equal(result.retrieval?.earlyStopped, true);
  assert.equal(result.candidates?.[0].provenance?.[0].queryId, "q2");
  assert.deepEqual(result.track.artists, ["米津玄師"]);
});

test("a JP-first miss still gives the precise CN search a chance before broader queries", async () => {
  const result = await match(track("感電", "米津玄師"), async (_term, store) =>
    store === "cn" ? [song("hit", "感電", "米津玄師")] : []
  );
  assert.equal(result.selectedId, "hit");
  assert.deepEqual(
    result.retrieval?.queries.map((q) => [q.storefront, q.term, q.required]),
    [
      ["jp", "感電 米津玄師", true],
      ["cn", "感電 米津玄師", false]
    ]
  );
});

test("a late account match survives four full native pages and the candidate cap", async () => {
  let page = 0;
  const result = await match(track("花火", "黒魔"), async (_term, store) => {
    if (store === "us") return [song("winner", "花火", "黒魔")];
    page++;
    return Array.from({ length: 15 }, (_, i) => song(`${page}-${i}`, `Noise ${i}`, "Other"));
  });
  assert.equal(page, 4);
  assert.equal(result.retrieval?.uniqueCandidateCount, 60);
  assert.equal(result.retrieval?.earlyStopped, true);
  assert.equal(result.selectedId, "winner");
  assert.equal(result.candidates?.[0].provenance?.[0].queryId, "q5");
});
