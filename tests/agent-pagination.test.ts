import assert from "node:assert/strict";
import test from "node:test";
import type { APIRequestContext, APIResponse } from "playwright";
import { PlaywrightAppleApiSession } from "../src/apple/api.js";

function fixture(reply: (url: URL) => unknown, endpoint = "search") {
  const urls: URL[] = [];
  const context = {
    fetch: async (path: string) => {
      assert.ok(path.startsWith(`/v1/catalog/us/${endpoint}?`), "only constructed relative catalog URLs");
      const url = new URL(path, "https://amp-api.music.apple.com");
      urls.push(url);
      const text = JSON.stringify(reply(url));
      return {
        ok: () => true,
        status: () => 200,
        headers: () => ({}),
        text: async () => text,
        dispose: async () => {}
      } as APIResponse;
    },
    dispose: async () => {},
    storageState: async () => ({ cookies: [], origins: [] })
  } as unknown as APIRequestContext;
  const session = new PlaywrightAppleApiSession(
    context,
    [],
    "offline-user",
    "offline-developer",
    { minRequestIntervalMs: 0, maxAttempts: 1 },
    async () => context,
    async () => {}
  );
  return { session, urls };
}
const song = (id: string) => ({
  id,
  type: "songs",
  attributes: { name: "Fixture", artistName: "Artist", albumName: "Album" }
});

test("production searchPage uses bounded offset/limit, preserves order and follows only extracted offsets", async (t) => {
  const f = fixture((url) =>
    Number(url.searchParams.get("offset")) === 0
      ? {
          results: {
            songs: {
              data: [song("999"), song("1")],
              next: "/v1/catalog/us/search?types=songs&offset=2",
              meta: { total: 3 }
            }
          }
        }
      : { results: { songs: { data: [song("2")], meta: { total: 3 } } } }
  );
  t.after(() => f.session.close());
  const first = await f.session.searchPage("one & two", "us", 0, 2);
  assert.deepEqual(
    first.songs.map((s) => s.id),
    ["999", "1"]
  );
  assert.equal(first.total, 3);
  assert.equal(first.nextOffset, 2);
  assert.equal(first.hasMore, true);
  const next = await f.session.searchPage("one & two", "us", first.nextOffset!, 2);
  assert.equal(next.hasMore, false);
  assert.equal(next.nextOffset, null);
  assert.deepEqual(
    f.urls.map((u) => u.searchParams.get("offset")),
    ["0", "2"]
  );
  assert.ok(f.urls.every((u) => u.searchParams.get("term") === "one & two" && u.searchParams.get("limit") === "2"));
});
test("unknown catalog totals remain null; ordinary matcher search retains its original 15-result interface", async (t) => {
  const f = fixture(() => ({ results: { songs: { data: [song("1")] } } }));
  t.after(() => f.session.close());
  const page = await f.session.searchPage("fixture", "us", 0, 10);
  assert.equal(page.total, null);
  assert.equal(page.hasMore, false);
  assert.deepEqual(await f.session.search("fixture", "us"), [song("1")]);
  assert.equal(f.urls[1].searchParams.get("limit"), "15");
  assert.equal(f.urls[1].searchParams.has("offset"), false);
});
for (const next of [
  "https://evil.invalid/v1/catalog/us/search?offset=1",
  "/v1/catalog/jp/search?offset=1",
  "/v1/catalog/us/search?offset=0",
  "/v1/catalog/us/search?offset=-1",
  "/v1/catalog/us/search?offset=100001",
  "/v1/catalog/us/search?offset=NaN"
]) {
  test(`untrusted/non-progressing pagination is rejected: ${next}`, async (t) => {
    const f = fixture(() => ({ results: { songs: { data: [song("1")], next } } }));
    t.after(() => f.session.close());
    await assert.rejects(f.session.searchPage("fixture", "us", 0, 10), /pagination/);
    assert.equal(f.urls.length, 1);
  });
}
test("pagination uses the provider's next offset even when visible results omit filtered rows", async (t) => {
  const f = fixture(() => ({ results: { songs: { data: [song("1")], next: "/v1/catalog/us/search?offset=10" } } }));
  t.after(() => f.session.close());
  const page = await f.session.searchPage("fixture", "us", 0, 10);
  assert.equal(page.songs.length, 1);
  assert.equal(page.nextOffset, 10);
  assert.equal(page.hasMore, true);
  assert.equal(page.total, null);
});
test("malformed 200 and error envelopes never count as successful empty searches", async (t) => {
  for (const invalid of [
    {},
    { results: [] },
    { results: { songs: {} } },
    { results: {}, errors: [{ status: "429" }] }
  ]) {
    const f = fixture(() => invalid);
    t.after(() => f.session.close());
    await assert.rejects(f.session.searchPage("fixture", "us", 0, 10), /Invalid Apple search/);
    await assert.rejects(f.session.search("fixture", "us"), /Invalid Apple search/);
  }
  const f = fixture(() => ({ results: {} }));
  t.after(() => f.session.close());
  assert.deepEqual(await f.session.searchPage("fixture", "us", 0, 10), {
    songs: [],
    hasMore: false,
    nextOffset: null,
    total: null
  });
});

test("read-only store validation only accepts requested numeric song IDs and genuine catalog responses", async (t) => {
  const f = fixture(() => ({ data: [song("19")] }), "songs");
  t.after(() => f.session.close());
  assert.deepEqual(await f.session.songsByIds(["19", "17"], "us"), [song("19")]);
  assert.equal(f.urls[0].searchParams.get("ids"), "19,17");
  for (const ids of [[], ["19?offset=1"], Array(51).fill("19")]) await assert.rejects(f.session.songsByIds(ids, "us"));
  await assert.rejects(f.session.songsByIds(["1"], "../us"));
  assert.equal(f.urls.length, 1);
  for (const reply of [{ data: [song("17")] }, { data: [song("19"), song("19")] }, { data: [], errors: [{}] }, {}]) {
    const invalid = fixture(() => reply, "songs");
    t.after(() => invalid.session.close());
    await assert.rejects(invalid.session.songsByIds(["19"], "us"), /Invalid Apple catalog songs/);
  }
});

test("bad pagination bounds fail before any catalog request", async (t) => {
  const f = fixture(() => ({}));
  t.after(() => f.session.close());
  await assert.rejects(f.session.searchPage("fixture", "us", -1, 10));
  await assert.rejects(f.session.searchPage("fixture", "us", 0, 11));
  await assert.rejects(f.session.searchPage("fixture", "../us", 0, 10));
  assert.equal(f.urls.length, 0);
});
