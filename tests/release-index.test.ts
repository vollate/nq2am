import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { strToU8, zipSync } from "fflate";
import type { ArtistAliasSnapshot } from "../src/apple/artistAliasIndex.js";
import { aliasKey } from "../src/apple/recordingMetadata.js";
import { loadReleaseIndex, type ReleaseEntry } from "../src/apple/releaseIndex.js";
import type { NormalizedTrack } from "../src/types.js";

type Source = ReleaseEntry["source"];

function snapshot(...ids: Source[]): ArtistAliasSnapshot {
  return {
    refreshedAt: "2026-01-10T00:00:00.000Z",
    sources: ids.map((id) => ({ id, license: "CC BY 4.0", attribution: id, url: "" })),
    groupByKey: new Map()
  };
}

async function temporary(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nq2am-release-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "alias-dumps"));
  return dir;
}

function path(dir: string, source: Source = "vocadb"): string {
  return join(dir, "alias-dumps", `${source}-dump.zip`);
}

function dump(entries: Record<string, unknown>, level: 0 | 6 = 6): Buffer {
  const pages: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(entries)) {
    pages[`${name}.json`] = data instanceof Uint8Array ? data : strToU8(JSON.stringify(data));
  }
  return Buffer.from(zipSync(pages, { level }));
}

function tracks(...albums: string[]): NormalizedTrack[] {
  return albums.map((albumName) => ({
    albumName,
    originalName: "unused",
    artists: [],
    source: { provider: "qq", raw: () => {} }
  }));
}

const names = (...values: string[]) => values.map((value) => ({ value, language: "Unspecified" }));
const credit = (id: number, roles = 0, isSupport = false) => ({ id, roles, isSupport, nameHint: `credit ${id}` });
const slot = (id: number, trackNumber = 1, discNumber = 1) => ({ id, trackNumber, discNumber });
const album = (id: number, name: string, songId: number) => ({ id, names: names(name), songs: [slot(songId)] });
const song = (id: number, title: string) => ({ id, names: names(title), artists: [credit(1, 512)] });

test("joins real dump-shaped slots, localized versions and role flags without promoting the release's roster", async (t) => {
  const dir = await temporary(t);
  const main = {
    id: 101,
    names: names("水面", "WATER LINE", "Water-Line"),
    translatedName: { default: "水面", romaji: "Minamo" },
    artists: [credit(1), credit(2), credit(3), credit(4), credit(5), credit(6, 0, true), credit(7, 8)],
    songs: [slot(9743, 4, 2), slot(9744, 5, 2)]
  };
  await writeFile(
    path(dir),
    dump({
      "Albums/0": [main, album(102, "Not requested", 9743)],
      "Songs/7000": [
        {
          id: 9743,
          songType: "Remix",
          lengthSeconds: 271,
          originalVersion: { id: 80, nameHint: "Original" },
          names: names("光 (Live Remix)", "Light (Live Remix)"),
          translatedName: { romaji: "Hikari (Live Remix)" },
          artists: [credit(1, 576), credit(4), credit(8, 16), credit(9, 512, true), credit(10, 6), credit(0, 512)],
          albums: [slot(101, 4, 2), slot(102)]
        },
        { ...song(9744, "Light (Instrumental)"), artists: [credit(2)], albums: [slot(101, 5, 2)] }
      ],
      "Artists/0": [
        { id: 1, artistType: "Vocalist", names: names("氷見", "Himi"), translatedName: { english: "HIMI" } },
        { id: 2, artistType: "Vocaloid", names: names("Second voice") },
        { id: 3, artistType: "Circle", names: names("群青", "Blue Circle") },
        { id: 4, artistType: "Illustrator", names: names("Artwork") },
        { id: 5, artistType: "Label", names: names("Label") },
        { id: 6, artistType: "Band", names: names("Support band") },
        { id: 7, artistType: "Group", names: names("Distribution") },
        { id: 8, artistType: "Producer", names: names("Cover art only") },
        { id: 9, artistType: "Vocalist", names: names("Backing") },
        { id: 10, artistType: "Producer", names: names("Composer") }
      ]
    })
  );
  const index = await loadReleaseIndex(dir, snapshot("vocadb"), undefined, tracks("原文（Minamo）"));
  assert.ok(index);
  assert.deepEqual([...index.byAlbum.keys()], [aliasKey("水面"), aliasKey("Water-Line"), aliasKey("Minamo")]);
  const entries = index.byAlbum.get(aliasKey("water line"));
  assert.equal(entries?.length, 2);
  const [first, second] = entries;
  assert.equal(first, index.byAlbum.get(aliasKey("水面"))?.[0]);
  assert.deepEqual([first.source, first.albumId, first.songId, first.disc, first.track], ["vocadb", 101, 9743, 2, 4]);
  assert.deepEqual(first.albums, ["水面", "WATER LINE", "Water-Line", "Minamo"]);
  assert.deepEqual(first.titles, ["光 (Live Remix)", "Light (Live Remix)", "Hikari (Live Remix)"]);
  assert.equal(first.songType, "Remix");
  assert.equal(first.durationSeconds, 271);
  assert.deepEqual(first.artists[0], {
    names: ["氷見", "Himi", "HIMI"],
    artistId: 1,
    roles: ["Lyricist", "Vocalist"],
    type: "Vocalist",
    roleMask: 576,
    support: false
  });
  assert.deepEqual(
    first.artists.map((a) => a.roles),
    [["Lyricist", "Vocalist"], ["Arranger", "Composer"], ["Vocalist"]]
  );
  assert.deepEqual(first.artists[2].names, ["credit 0"]);
  assert.deepEqual(
    first.otherCredits?.map((a) => a.artistId),
    [4, 8, 9]
  );
  assert.equal(first.otherCredits?.[2].support, true);
  assert.deepEqual(first.albumArtists, [["氷見", "Himi", "HIMI"]]);
  assert.deepEqual(first.albumGroups, [["群青", "Blue Circle"]]);
  assert.deepEqual(second.albumArtists, [["Second voice"]]);
  assert.deepEqual(second.artists[0].roles, ["Default"]);
  assert.equal(second.artists[0].type, "Vocaloid");
  assert.deepEqual(second.titles, ["Light (Instrumental)"]);
});

test("preserves ambiguous releases, repeated placements and conflicting source-local IDs", async (t) => {
  const dir = await temporary(t);
  for (const source of ["touhoudb", "utaitedb"] as const) {
    await writeFile(
      path(dir, source),
      dump(
        {
          "Albums/0": [{ ...album(1, "Same!", 12), songs: [slot(12), slot(12, 2, 2)] }, album(2, "ＳＡＭＥ", 13)],
          "Songs/0": [song(12, "Opening"), song(13, "Opening")],
          "Artists/0": [{ id: 1, names: names(`${source} singer`), artistType: "Utaite" }]
        },
        0
      )
    );
  }
  const index = await loadReleaseIndex(dir, snapshot("utaitedb", "touhoudb"));
  const entries = index?.byAlbum.get(aliasKey("same"));
  assert.equal(entries?.length, 6);
  assert.deepEqual(
    entries.map((e) => [e.albumId, e.songId, e.disc, e.track]),
    [
      [1, 12, 1, 1],
      [1, 12, 2, 2],
      [2, 13, 1, 1],
      [1, 12, 1, 1],
      [1, 12, 2, 2],
      [2, 13, 1, 1]
    ]
  );
  for (const entry of entries) assert.equal(entry.artists[0].names[0], `${entry.source} singer`);
  const next = await loadReleaseIndex(dir, snapshot("touhoudb"), undefined, tracks("Same"));
  assert.equal(next?.byAlbum.get("same")?.length, 3);
  assert.equal(index?.byAlbum.get("same")?.length, 6);
});

test("absent, inactive, partial, stale or broken dumps are optional, and misses do not poison later batches", async (t) => {
  const dir = await temporary(t);
  const active = snapshot("vocadb", "utaitedb");
  assert.equal(await loadReleaseIndex(dir, active), undefined);
  await writeFile(path(dir), strToU8("not a ZIP"));
  assert.equal(await loadReleaseIndex(dir, active), undefined);
  await writeFile(path(dir, "utaitedb"), dump({ "Albums/0": [album(1, "One", 2)], "Songs/0": [song(2, "New")] }));
  assert.equal(await loadReleaseIndex(dir, { ...active, refreshedAt: undefined }), undefined);
  assert.equal(await loadReleaseIndex(dir, { ...active, refreshedAt: "invalid" }), undefined);
  assert.equal(await loadReleaseIndex(dir, snapshot("vocadb")), undefined);
  assert.equal(await loadReleaseIndex(dir, active, undefined, []), undefined);
  const meta = `${path(dir, "utaitedb")}.meta.json`;
  await writeFile(meta, JSON.stringify({ partial: { 0: 10 } }));
  assert.equal(await loadReleaseIndex(dir, active), undefined);
  await writeFile(meta, JSON.stringify({ lastModified: "Fri, 16 Jan 2026 10:00:00 GMT" }));
  assert.equal(await loadReleaseIndex(dir, active), undefined);
  const later = await loadReleaseIndex(dir, { ...active, refreshedAt: "2026-01-17T10:00:00Z" });
  assert.equal(later?.byAlbum.get("one")?.[0].source, "utaitedb");
});

test("rejects invalid UTF-8, CRC damage, unlinked slots, broken rows and contradictory placements", async (t) => {
  const dir = await temporary(t);
  const zip = dump(
    {
      "Albums/0": [album(8, "Wrong", 3)],
      "Albums/1000": strToU8("[not-json"),
      "Albums/2000": [
        null,
        false,
        { id: -5 },
        album(9, "x".repeat(1000), 3),
        {
          id: 7,
          names: [null, ...names("Good", "\ufffd", "\ud800")],
          songs: [null, slot(0), slot(-2), slot(8, 1.5), slot(7, 0), slot(5), slot(3), slot(4), slot(6), slot(99)]
        }
      ],
      "Songs/0": [
        null,
        { id: "5" },
        { id: 5, names: names("\ufffd") },
        { ...song(3, "Valid"), lengthSeconds: -1 },
        { ...song(4, "Contradiction"), albums: [slot(7, 2)] }
      ],
      "Songs/1000": Buffer.concat([strToU8('[{"id":6,"names":[{"value":"'), Buffer.from([255]), strToU8('"}]}]')]),
      "Other/0": [album(1, "Wrong", 3)]
    },
    0
  );
  const at = zip.indexOf("Wrong");
  assert.ok(at > 0);
  zip[at] ^= 1; // Still valid JSON, invalid checksum.
  await writeFile(path(dir), zip);
  const index = await loadReleaseIndex(dir, snapshot("vocadb"));
  assert.deepEqual([...(index?.byAlbum.keys() ?? [])], ["good"]);
  const entries = index?.byAlbum.get("good");
  assert.equal(entries?.length, 1);
  assert.deepEqual(entries[0].albums, ["Good"]);
  assert.equal(entries[0].songId, 3);
  assert.equal(entries[0].durationSeconds, undefined);
});

test("a malformed deflate stream or excessive declared size does not discard neighboring pages", async (t) => {
  const dir = await temporary(t);
  const zip = dump({
    "Songs/0": [song(1, "Damaged")],
    "Songs/1000": [song(2, "Oversized")],
    "Songs/2000": [song(3, "Intact")],
    "Albums/0": [{ ...album(1, "Partial", 1), songs: [slot(1), slot(2, 2), slot(3, 3)] }]
  });
  const first = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
  zip[first] |= 6; // Reserved DEFLATE block type.
  const central = zip.readUInt32LE(zip.length - 6);
  const second = zip.indexOf("Songs/1000.json", central) - 46;
  assert.ok(second > central);
  zip.writeUInt32LE(0x7fffffff, second + 24);
  await writeFile(path(dir), zip);
  const index = await loadReleaseIndex(dir, snapshot("vocadb"));
  assert.deepEqual(
    index?.byAlbum.get("partial")?.map((entry) => entry.songId),
    [3]
  );
});

test("uses first-row IDs rather than filenames and tolerates overlapping artist pages", async (t) => {
  const dir = await temporary(t);
  const fillers = { tags: [], notes: "z".repeat(20_000) };
  await writeFile(
    path(dir),
    dump({
      "Albums/0": [album(1, "Sparse", 9081)],
      "Songs/0": [
        { tags: [], ...song(9000, "First") },
        { ...fillers, ...song(9081, "Right"), artists: [credit(36), credit(44)] }
      ],
      "Songs/1000": [
        { tags: [], ...song(9200, "First") },
        { ...fillers, ...song(9300, "Wrong") }
      ],
      "Artists/0": [
        { tags: [], id: 1 },
        { ...fillers, id: 44, names: names("A"), artistType: "Producer" }
      ],
      "Artists/1000": [
        { tags: [], id: 2 },
        { ...fillers, id: 36, names: names("B"), artistType: "Producer" }
      ]
    })
  );
  const index = await loadReleaseIndex(dir, snapshot("vocadb"), undefined, tracks("Sparse"));
  const entry = index?.byAlbum.get("sparse")?.[0];
  assert.deepEqual(entry?.titles, ["Right"]);
  assert.deepEqual(
    entry?.artists.map((a) => a.names),
    [["B"], ["A"]]
  );
});

test("propagates abort reasons before validation and during worker execution, then allows a retry", async (t) => {
  const dir = await temporary(t);
  const active = snapshot("vocadb");
  await assert.rejects(loadReleaseIndex(dir, snapshot(), AbortSignal.abort()), { name: "AbortError" });
  await writeFile(path(dir), dump({ "Albums/0": [album(1, "Retry", 42)], "Songs/0": [song(42, "Track")] }));
  const controller = new AbortController();
  const reason = new Error("stop this batch");
  const pending = loadReleaseIndex(dir, active, controller.signal, tracks("Retry"));
  await setImmediate();
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.ok((await loadReleaseIndex(dir, active))?.byAlbum.has("retry"));
});
