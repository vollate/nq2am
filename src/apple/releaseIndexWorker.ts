import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { aliasKey } from "./recordingMetadata.js";
import type { ReleaseCredit, ReleaseEntry, ReleaseIndex, ReleaseIndexRequest } from "./releaseIndex.js";
import { type DumpPage, dumpPages } from "./releaseIndexZip.js";

// All file I/O, decompression, JSON parsing and alias folding happen in this disposable worker.
type Row = Record<string, unknown>;
type CreditRef = { id: number; hint?: string; mask: number; support: boolean };
type Artist = { names: string[]; type?: string };
type Position = { songId: number; disc: number; track: number };
type Album = { albumId: number; albums: string[]; credits: CreditRef[]; positions: Position[] };
type Song = {
  titles: string[];
  credits: CreditRef[];
  durationSeconds?: number;
  songType?: string;
  placements?: Set<string>;
};

const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_POSITIONS = 10_000;
const MAX_CREDITS = 50_000;

function integer(value: unknown, max = 0x7fffffff): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

function text(value: unknown, max = 512): string | undefined {
  if (typeof value !== "string" || value.length > max || !value.trim() || /[\p{Cc}\p{Cs}\ufffd]/u.test(value)) return;
  return value;
}

function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown, max: number): Row[] {
  return Array.isArray(value) && value.length <= max ? value.filter(record) : [];
}

function names(row: Row): string[] {
  const translated = record(row.translatedName) ? row.translatedName : {};
  const values = rows(row.names, 64).map((item) => item.value);
  values.push(translated.default, translated.japanese, translated.romaji, translated.english);
  const result = new Set<string>();
  for (const value of values) {
    const name = text(value);
    if (name) result.add(name);
  }
  return [...result];
}

function albumKeys(albums: readonly string[]): string[] {
  return [...new Set(albums.map(aliasKey).filter(Boolean))];
}

function requestedKeys(albumNames: Set<string>): Set<string> {
  const keys = new Set<string>();
  for (const name of albumNames) {
    const both = /^(.+?)[(（]([^()（）]+)[)）]\s*$/u.exec(name);
    // Broaden only the prefilter. The index itself is keyed solely by actual database names.
    for (const key of albumKeys(both ? [name, both[1], both[2]] : [name])) keys.add(key);
  }
  return keys;
}

function pageRows(page: DumpPage): Row[] {
  try {
    const bytes = page.read();
    if (bytes) return rows(JSON.parse(decoder.decode(bytes)), 2000);
  } catch {
    // Invalid UTF-8 or JSON cannot supply credits.
  }
  return [];
}

// The filenames are row offsets, NOT ID ranges. The exporter starts each object with tags.
// Probe only a few compressed KB for the first row; unfamiliar layouts get a full page check.
function firstId(page: DumpPage): number | undefined {
  if (page.size <= 16_384) return;
  const bytes = page.read(true);
  if (bytes?.toString("utf8", 0, 9) !== '[{"tags":') return;
  const end = bytes.indexOf('},{"tags":');
  if (end < 0) return;
  try {
    const first = JSON.parse(bytes.toString("utf8", 1, end + 1));
    if (integer(first.id)) return first.id;
  } catch {
    // Truncated prefix or a nested object with the same field.
  }
}

function visitIds(pages: DumpPage[], ids: Set<number>, ordered: boolean, visit: (row: Row, id: number) => void): void {
  const pending = [...ids].sort((a, b) => a - b);
  for (let i = pages.length - 1; i >= 0 && pending.length; i--) {
    const page = pages[i];
    const first = firstId(page);
    if (first && first > pending[pending.length - 1]) continue;
    for (const row of pageRows(page)) {
      if (integer(row.id) && ids.delete(row.id)) visit(row, row.id);
    }
    // Song pages are globally sorted. Drop dangling IDs in a range already checked. Artist
    // pages are sorted *individually*, with overlapping ranges, so only drop resolved IDs.
    while (pending.length) {
      const id = pending[pending.length - 1];
      if (ids.has(id) && !(ordered && first && id >= first)) break;
      pending.pop();
    }
  }
}

function creditRefs(value: unknown): CreditRef[] {
  const result: CreditRef[] = [];
  for (const item of rows(value, 512)) {
    if (!integer(item.id) && item.id !== 0) continue;
    if (!integer(item.roles) && item.roles !== 0) continue;
    if (typeof item.isSupport !== "boolean") continue;
    result.push({ id: item.id, mask: item.roles, support: item.isSupport, hint: text(item.nameHint) });
  }
  return result;
}

// ArtistRoles is a flags enum, not an artist type. Keep unrecognised bits and the original
// mask instead of guessing a musical role. In particular, 0 also occurs on illustrators.
const ROLE_FLAGS = [
  "Animator",
  "Arranger",
  "Composer",
  "Distributor",
  "Illustrator",
  "Instrumentalist",
  "Lyricist",
  "Mastering",
  "Publisher",
  "Vocalist",
  "VoiceManipulator",
  "Other",
  "Mixer",
  "Chorus",
  "Encoder"
];
const MUSIC_ROLES = new Set(["Arranger", "Composer", "Instrumentalist", "Vocalist"]);
const GROUP_TYPES = new Set(["Circle", "Group", "Band"]);
const MUSIC_TYPES = new Set([
  ...GROUP_TYPES,
  "Producer",
  "Instrumentalist",
  "Vocalist",
  "OtherVocalist",
  "Utaite",
  "Vocaloid",
  "UTAU",
  "SynthesizerV",
  "CeVIO",
  "VoiSona",
  "NEUTRINO",
  "ACEVirtualSinger",
  "OtherVoiceSynthesizer",
  "NewType",
  "AIVOICE",
  "VOICEVOX",
  "Voiceroid"
]);

function roles(mask: number): string[] {
  if (!mask) return ["Default"];
  const result: string[] = [];
  for (let i = 0; 2 ** i <= mask; i++) {
    if (mask & (2 ** i)) result.push(ROLE_FLAGS[i] ?? `Flag${2 ** i}`);
  }
  return result;
}

function credits(
  refs: CreditRef[],
  people: Map<number, Artist>
): { artists: ReleaseCredit[]; otherCredits: ReleaseCredit[] } {
  const artists: ReleaseCredit[] = [];
  const otherCredits: ReleaseCredit[] = [];
  for (const { id, hint, mask, support } of refs) {
    const person = people.get(id);
    const type = person?.type;
    const names = person?.names.length ? person.names : hint ? [hint] : [];
    if (!names.length) continue;
    const credit = { names, roles: roles(mask), artistId: id || undefined, type, support, roleMask: mask };
    const music = mask ? credit.roles.some((role) => MUSIC_ROLES.has(role)) : MUSIC_TYPES.has(type ?? "");
    if (!support && music && type !== "Label") artists.push(credit);
    else otherCredits.push(credit);
  }
  return { artists, otherCredits };
}

function project(fd: number, size: number, source: ReleaseEntry["source"], keys?: Set<string>): ReleaseEntry[] {
  const pages = dumpPages(fd, size);
  if (!pages.Songs.length || !pages.Albums.length) return [];
  if (!keys && pages.Albums.reduce((sum, page) => sum + page.size, 0) > 4 * 1024 ** 2) return [];
  const albums: Album[] = [];
  const songIds = new Set<number>();
  const artistIds = new Set<number>();
  let positionCount = 0;
  let creditCount = 0;
  const collect = (value: unknown): CreditRef[] => {
    const refs = creditRefs(value);
    creditCount += refs.length;
    if (creditCount > MAX_CREDITS) throw new Error("Too many credits");
    for (const ref of refs) if (ref.id) artistIds.add(ref.id);
    return refs;
  };

  for (const page of pages.Albums) {
    for (const row of pageRows(page)) {
      if (!integer(row.id)) continue;
      const titles = names(row);
      if (!albumKeys(titles).some((key) => !keys || keys.has(key))) continue;
      const positions: Position[] = [];
      for (const { id, discNumber, trackNumber } of rows(row.songs, 1024)) {
        // ID zero is a free-text slot, not a concrete recording.
        if (!integer(id) || !integer(discNumber, 512) || !integer(trackNumber, 9999)) continue;
        if (++positionCount > MAX_POSITIONS) return [];
        positions.push({ songId: id, disc: discNumber, track: trackNumber });
        songIds.add(id);
      }
      if (positions.length) albums.push({ albumId: row.id, albums: titles, positions, credits: collect(row.artists) });
    }
  }
  if (!songIds.size) return [];

  const songs = new Map<number, Song>();
  visitIds(pages.Songs, songIds, true, (row, id) => {
    const titles = names(row);
    if (!titles.length) return;
    const placements = row.albums === undefined ? undefined : new Set<string>();
    for (const a of rows(row.albums, 1024)) {
      if (integer(a.id) && integer(a.discNumber) && integer(a.trackNumber)) {
        placements?.add(`${a.id}:${a.discNumber}:${a.trackNumber}`);
      }
    }
    songs.set(id, {
      titles,
      placements,
      credits: collect(row.artists),
      durationSeconds: integer(row.lengthSeconds, 86_400) ? row.lengthSeconds : undefined,
      songType: text(row.songType, 64)
    });
  });
  if (!songs.size) return [];
  const people = new Map<number, Artist>();
  visitIds(pages.Artists, artistIds, false, (row, id) => {
    people.set(id, { names: names(row), type: text(row.artistType, 64) });
  });

  const entries: ReleaseEntry[] = [];
  for (const album of albums) {
    const { albumId, albums: titles } = album;
    const roster = credits(album.credits, people).artists;
    const albumGroups = roster.filter((a) => GROUP_TYPES.has(a.type ?? "")).map((a) => a.names);
    for (const position of album.positions) {
      const song = songs.get(position.songId);
      if (!song || (song.placements && !song.placements.has(`${albumId}:${position.disc}:${position.track}`))) continue;
      const { artists, otherCredits } = credits(song.credits, people);
      const ids = new Set(artists.map((a) => a.artistId));
      const albumArtists = roster.filter((a) => a.artistId && ids.has(a.artistId)).map((a) => a.names);
      entries.push({
        source,
        albumId,
        albums: titles,
        ...position,
        titles: song.titles,
        durationSeconds: song.durationSeconds,
        songType: song.songType,
        artists,
        otherCredits,
        albumArtists,
        albumGroups
      });
    }
  }
  return entries;
}

function readSource(request: ReleaseIndexRequest, source: ReleaseEntry["source"], keys?: Set<string>): ReleaseEntry[] {
  const path = join(request.dir, `${source}-dump.zip`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < 22 || before.size > 1024 ** 3) return [];
    // The downloader may preallocate incomplete files. Local mtimes also change on a copy,
    // so use the optional download metadata, not mtime, to compare with the catalog refresh.
    const metaPath = `${path}.meta.json`;
    const stat = lstatSync(metaPath, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.size > 64 * 1024) return [];
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      if (!record(meta) || (meta.total !== undefined && meta.total !== before.size)) return [];
      if (meta.lastModified !== undefined) {
        const date = Date.parse(text(meta.lastModified, 128) ?? "");
        if (!Number.isFinite(date) || date > request.refreshedAt) return [];
      }
      if (meta.partial && Object.keys(meta.partial).length) return [];
      if (integer(meta.segmentSize) && meta.total) {
        const count = Math.ceil(before.size / meta.segmentSize);
        if (!Array.isArray(meta.completed) || meta.completed.length !== count) return [];
        if (
          new Set(meta.completed).size !== count ||
          meta.completed.some((i) => !Number.isInteger(i) || i < 0 || i >= count)
        )
          return [];
      }
    }
    const entries = project(fd, before.size, source, keys);
    const after = fstatSync(fd);
    return before.mtimeMs === after.mtimeMs && before.size === after.size ? entries : [];
  } finally {
    closeSync(fd);
  }
}

function load(request: ReleaseIndexRequest): ReleaseIndex | undefined {
  const keys = request.albumNames && requestedKeys(request.albumNames);
  if (keys && !keys.size) return;
  const byAlbum = new Map<string, ReleaseEntry[]>();
  for (const source of request.sources) {
    try {
      for (const entry of readSource(request, source, keys)) {
        for (const key of albumKeys(entry.albums)) {
          const bucket = byAlbum.get(key);
          if (bucket) bucket.push(entry);
          else byAlbum.set(key, [entry]);
        }
      }
    } catch {
      // A missing, corrupt or oversized optional dump cannot invalidate the other sources.
    }
  }
  return byAlbum.size ? { byAlbum } : undefined;
}

parentPort?.postMessage(load(workerData));
