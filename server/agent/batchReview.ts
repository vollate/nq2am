import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { aliasKey, normalizeRecordingText, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import { loadReleaseIndex, type ReleaseIndex } from "../../src/apple/releaseIndex.js";
import { compactAlbumText, unconfirmedMix } from "../../src/apple/scoring.js";
import { compareVersionRelation, identityDescriptors } from "../../src/apple/versionSemantics.js";
import { getDataDir } from "../../src/dataDir.js";
import type { AppleCandidate, AppleMatchResult, NormalizedTrack } from "../../src/types.js";

type Anchor = {
  id: string;
  isrc: string;
  title: string;
  artist: string;
  sourceArtist: string;
  offset: number;
  edition: boolean;
};

type Release = { store: string; id: string; anchors: Anchor[] };
export type AgentBatch = {
  readonly aliases: ArtistAliasSnapshot;
  readonly index?: ReleaseIndex;
  readonly releases: ReadonlyMap<string, readonly Release[]>;
};

// Never fetch artwork or trust a title alone as an album ID. The source artwork
// reference groups tracks from the same provider; the Apple album must be scoped
// to a real catalog URL, store and track ID. No sibling decisions are consulted.
function sourceKey(track: NormalizedTrack) {
  const album = compactAlbumText(track.albumName ?? "");
  if (!album || !track.albumCoverUrl) return;
  return JSON.stringify([track.source.provider, album, track.albumCoverUrl]);
}

function albumId(candidate: AppleCandidate) {
  if (!candidate.url || !candidate.storefront) return;
  try {
    const url = new URL(candidate.url);
    if (url.origin !== "https://music.apple.com" || url.searchParams.get("i") !== candidate.id) return;
    const match = /^\/([a-z]{2})\/album\/(?:[^/]+\/)?(\d{1,20})\/?$/u.exec(url.pathname);
    if (match && match[1] === candidate.storefront) return match[2];
  } catch {
    return;
  }
}

function anchor(track: NormalizedTrack, c: AppleCandidate): Anchor | undefined {
  if (
    !c.isrc ||
    !/^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/u.test(c.isrc) ||
    !c.durationMs ||
    !track.durationMs ||
    !c.albumName ||
    !track.albumName ||
    compactAlbumText(track.albumName) !== compactAlbumText(c.albumName) ||
    unconfirmedMix(track.albumName, c.albumName)
  )
    return;
  const a = parseRecordingMetadata(track.originalName),
    b = parseRecordingMetadata(c.name);
  const title = aliasKey(a.baseTitle);
  if (
    !title ||
    title !== aliasKey(b.baseTitle) ||
    a.featuredArtists.length ||
    b.featuredArtists.length ||
    a.recordingFacets.length ||
    b.recordingFacets.length ||
    !Number.isSafeInteger(track.durationMs) ||
    !Number.isSafeInteger(c.durationMs) ||
    c.durationMs <= 0 ||
    track.durationMs <= 0
  )
    return;
  const version = compareVersionRelation(a, b);
  const [suffix, ...others] = identityDescriptors(b);
  const edition =
    version === "named_omit" &&
    !identityDescriptors(a).length &&
    !a.structuralFacets.length &&
    aliasKey(c.albumName).length >= 4 &&
    aliasKey(c.albumName) !== title &&
    !others.length &&
    suffix?.kind === "named" &&
    suffix.payload === aliasKey(c.albumName) &&
    /^ver(?:sion)?[.\s]/iu.test(suffix.raw);
  const offset = c.durationMs - track.durationMs;
  if (edition ? Math.abs(offset) > 3000 : version !== "agree" || Math.abs(offset) > 150) return;
  if (track.artists.length !== 1 || !aliasKey(track.artists[0]) || !aliasKey(c.artistName)) return;
  return { title, id: c.id, isrc: c.isrc, offset, artist: c.artistName, sourceArtist: track.artists[0], edition };
}

/** Freeze independent catalog observations before the first Agent track. Never learn from
 * the order of execution, a prior model selection, or user-provided manual picks. */
export async function prepareAgentBatch(
  originals: readonly AppleMatchResult[],
  aliases: ArtistAliasSnapshot,
  signal: AbortSignal
): Promise<AgentBatch> {
  signal.throwIfAborted();
  const releases = new Map<string, Release[]>();
  for (const row of originals) {
    const key = sourceKey(row.track);
    if (!key || row.selectionSource === "manual" || row.selectionSource === "agent" || row.agentAttempt) continue;
    const bucket = releases.get(key) ?? [];
    for (const c of row.candidates ?? []) {
      const id = albumId(c);
      if (!id || !c.storefront) continue;
      const evidence = anchor(row.track, c);
      if (!evidence) continue;
      let entry = bucket.find((r) => r.id === id && r.store === c.storefront);
      if (!entry) {
        entry = { id, store: c.storefront, anchors: [] };
        bucket.push(entry);
      }
      entry.anchors.push(evidence);
    }
    if (bucket.length) releases.set(key, bucket);
  }
  const index = aliases.refreshedAt
    ? await loadReleaseIndex(
        getDataDir(),
        aliases,
        signal,
        originals.map((r) => r.track)
      )
    : undefined;
  signal.throwIfAborted();
  return { aliases, releases, index };
}

/** An album-wide edition label, unlike an arbitrary named version, can be
 * corroborated by a second distinct song with the same title suffix and cut offset. */
export function isAlbumEdition(batch: AgentBatch | undefined, track: NormalizedTrack, c: AppleCandidate): boolean {
  const key = sourceKey(track);
  if (!batch || !key) return false;
  const id = albumId(c);
  const entry = batch.releases.get(key)?.find((r) => r.id === id && r.store === c.storefront);
  if (!entry) return false;
  const a = anchor(track, c);
  if (!a?.edition) return false;
  // A repeated edition suffix says nothing about a new lineup. Preserve
  // separators and require the full byline on every corroborating track.
  const byline = normalizeRecordingText(a.artist);
  if (normalizeRecordingText(a.sourceArtist) !== byline) return false;
  const same = entry.anchors.filter((b) => b.title === a.title);
  return (
    same.some((b) => b.id === a.id && b.isrc === a.isrc && b.offset === a.offset) &&
    entry.anchors.every(
      (b) =>
        b.edition &&
        normalizeRecordingText(b.artist) === byline &&
        normalizeRecordingText(b.sourceArtist) === byline &&
        Math.abs(b.offset - a.offset) <= 20 &&
        (b.title !== a.title || b.isrc === a.isrc)
    ) &&
    entry.anchors.some((b) => b.title !== a.title && b.id !== a.id && b.isrc !== a.isrc)
  );
}

/** Corroborating tracks can suggest a billed name for a search, not authorize
 * a singer-to-circle mapping or an absence. Exclude the current song itself. */
export function albumSearchLead(batch: AgentBatch | undefined, track: NormalizedTrack, store: string) {
  const key = sourceKey(track);
  if (!key || !batch) return;
  const title = aliasKey(parseRecordingMetadata(track.originalName).baseTitle);
  const terms = new Set<string>();
  for (const release of batch.releases.get(key) ?? []) {
    if (release.store !== store) continue;
    const others = release.anchors.filter((entry) => entry.title !== title && !entry.edition);
    if (new Set(others.map((e) => e.title)).size < 2 || new Set(others.map((e) => e.isrc)).size !== others.length)
      continue;
    if (new Set(others.map((e) => aliasKey(e.artist))).size !== 1) continue;
    const term = `${track.albumName} ${others[0].artist}`.trim();
    if (term.length <= 200) terms.add(term);
  }
  if (terms.size === 1) return [...terms][0];
}
