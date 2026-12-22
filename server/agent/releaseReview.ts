import type { AgentCandidateAssessment } from "../../src/agent/types.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { aliasKey, normalizeRecordingText, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import type { ReleaseEntry, ReleaseIndex } from "../../src/apple/releaseIndex.js";
import { unconfirmedMix } from "../../src/apple/scoring.js";
import { compareVersionRelation, identityDescriptors } from "../../src/apple/versionSemantics.js";
import type { AppleCandidate, NormalizedTrack } from "../../src/types.js";
import { compatibleCreditShape } from "./artistReview.js";

type Artist = ReleaseEntry["artists"][number];
type Credit = AgentCandidateAssessment["artistIdentity"];
type Review = {
  pairs: Credit["pairs"];
  catalogCredit: NonNullable<Credit["catalogCredit"]>;
  trackRoles: NonNullable<Credit["trackRoles"]>;
  remix: boolean;
};

function albumNames(name: string) {
  const whole = normalizeRecordingText(name).replace(/\s+-\s+(single|ep)$/u, "");
  const bilingual = /^(.+?)\s*\(([^()]+)\)$/u.exec(whole);
  return { whole: aliasKey(whole), parts: bilingual?.slice(1).map(aliasKey) };
}
function sameAlbum(name: ReturnType<typeof albumNames>, entry: ReleaseEntry) {
  const keys = new Set(entry.albums.map(aliasKey));
  return keys.has(name.whole) || name.parts?.every((part) => part && keys.has(part));
}
function entriesFor(album: ReturnType<typeof albumNames>, index: ReleaseIndex) {
  const keys = [album.whole, ...(album.parts ?? [])];
  return [...new Set(keys.flatMap((key) => index.byAlbum.get(key) ?? []))].filter((entry) => sameAlbum(album, entry));
}
function matchesName(name: string, names: readonly string[], aliases: ArtistAliasSnapshot) {
  const key = aliasKey(name);
  if (!key) return false;
  const id = aliases.groupByKey.get(key);
  return names.some((n) => {
    const other = aliasKey(n);
    return (
      (other === key || (id !== undefined && id === aliases.groupByKey.get(other))) && compatibleCreditShape(name, n)
    );
  });
}
const synth = /^(?:Vocaloid|UTAU|CeVIO|SynthesizerV|VoiceSynthesizer|VoiSona|NEUTRINO|OtherVoiceSynthesizer)$/iu;
function isVocal(a: Artist) {
  if (a.roles.includes("Vocalist")) return true;
  return (
    a.roles.includes("Default") &&
    (synth.test(a.type ?? "") || /^(?:Utaite|Vocalist|OtherVocalist)$/iu.test(a.type ?? ""))
  );
}
function artistNames(a: Artist) {
  // Both services can omit the bank generation. Never treat two explicitly
  // different generations as aliases, or shorten a human artist's name.
  if (!synth.test(a.type ?? "")) return a.names;
  const names = a.names.flatMap((name) => {
    const base = name.match(/^(.{2,}?)\s+V\d+X?\s*\([^()]+\)$/iu)?.[1];
    return base ? [name, base] : [name];
  });
  return [...new Set(names)];
}

function credits(
  entry: ReleaseEntry,
  source: string[],
  display: string,
  guests: string[],
  requested: string[],
  aliases: ArtistAliasSnapshot
) {
  // Use track-level musical roles only. A support composer may corroborate a
  // shared credit but cannot stand in for a performer, even on a remix.
  const roles = entry.artists.filter(
    (a) =>
      !a.support &&
      (isVocal(a) ||
        /^(?:Producer|Circle|Band|Group|OtherGroup|Instrumentalist)$/iu.test(a.type ?? "") ||
        a.roles.some((r) => /^(?:Composer|Arranger|Producer|Remixer)$/iu.test(r)))
  );
  const support = (entry.otherCredits ?? []).filter((a) => a.support && a.roles.includes("Composer") && !isVocal(a));
  const participants = [...roles, ...support].map(artistNames);
  // The projection shares the exact names array when the artist ID occurs
  // in both rosters. A text collision must not turn a soloist into a group.
  const groups = entry.albumGroups ?? [];
  const roster = [...new Set([...participants, ...groups])];
  const voices = roles.flatMap((a, i) => (isVocal(a) ? [participants[i]] : []));
  if (!voices.length) return;
  const identify = (name: string) => {
    const candidates = roster.filter((names) => matchesName(name, names, aliases));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length) return;
    // A billed vocalist may carry their release's explicit circle as a
    // qualifier. Do not strip arbitrary parentheses, CV credits or members.
    const qualified = normalizeRecordingText(name).match(/^([^()]+)\(([^()]+)\)$/u);
    if (!qualified || !groups.some((g) => matchesName(qualified[2], g, aliases))) return;
    const v = voices.filter((names) => matchesName(qualified[1], names, aliases));
    if (v.length === 1) return v[0];
  };
  // Decompose an explicit "with" billing only if the *entire* recording
  // confirms each component. This is not a band -> member relation.
  const listed = source.flatMap((name) => (identify(name) ? [name] : name.split(/\s+with\s+/iu)));
  const principals = identify(display) ? [display] : display.split(/\s+&\s+|,\s+|×/u);
  const credited = [...principals, ...guests];
  const left = listed.map(identify),
    right = credited.map(identify);
  if (!left.length || !right.length || !left.every(Boolean) || !right.every(Boolean)) return;
  if (new Set(left).size !== left.length || new Set(right).size !== right.length) return;
  if (participants.slice(roles.length).some((p) => left.includes(p) !== right.includes(p))) return;
  if (
    guests.some((guest) => !left.includes(identify(guest))) ||
    requested.some((guest) => !right.includes(identify(guest)))
  )
    return;
  if (
    requested.length &&
    guests.length &&
    (requested.length !== guests.length || requested.some((n) => !guests.some((g) => identify(n) === identify(g))))
  )
    return;
  // All credited vocalists must be accounted for, not just a shared producer.
  // Only the full billed group can replace the entire roster of vocalists.
  const fullGroup = (side: typeof left) =>
    groups.length > 0 &&
    groups.every((group) => side.includes(group)) &&
    side.every((name) => name && groups.includes(name));
  const complete = (side: typeof left) => voices.every((v) => side.includes(v));
  const leftSings = complete(left),
    rightSings = complete(right);
  if (!(leftSings && rightSings) && !(leftSings && fullGroup(right)) && !(rightSings && fullGroup(left))) return;
  if (leftSings && rightSings) {
    const unequal = [...left, ...right].filter((v) => !left.includes(v) || !right.includes(v));
    // A circle and its track producer may be billed differently, provided
    // both releases name exactly the same voice(s) on this track.
    if (
      unequal.length &&
      !(
        unequal.length === 2 &&
        unequal.some((p) => p && groups.includes(p)) &&
        unequal.some((p) => p && roles[participants.indexOf(p)]?.type === "Producer")
      )
    )
      return;
  }
  if (listed.length > 20) return;
  return listed.map((name, i) => ({
    source: name,
    candidate: credited[right.indexOf(left[i])] ?? display,
    basis: "catalog_credit" as const
  }));
}

/** An explicit circle billing is a search term only. Do not use an album
 * roster to assign a vocalist or to conclude that a song is unavailable. */
export function releaseSearchLead(track: NormalizedTrack, aliases: ArtistAliasSnapshot, index?: ReleaseIndex) {
  if (!index || !track.albumName || !track.durationMs || !track.artists.length) return;
  const source = parseRecordingMetadata(track.originalName);
  const title = aliasKey(source.baseTitle);
  if (!title) return;
  const entries = entriesFor(albumNames(track.albumName), index).filter((entry) =>
    entry.titles.some((name) => {
      const song = parseRecordingMetadata(name);
      return aliasKey(song.baseTitle) === title && compareVersionRelation(source, song) === "agree";
    })
  );
  if (entries.length !== 1) return;
  const [entry] = entries;
  if (
    !entry.albumGroups?.length ||
    !entry.artists.some(
      (a) => !a.support && isVocal(a) && track.artists.some((name) => matchesName(name, artistNames(a), aliases))
    )
  )
    return;
  const term = `${track.albumName.trim()} ${entry.albumGroups[0][0]}`;
  if (term.length <= 200) return term;
}

/** Resolve a track-level credit, never a global artist relationship. Both
 * releases and both titles must resolve to the SAME unambiguous catalog track. */
export function reviewRelease(
  track: NormalizedTrack,
  c: AppleCandidate,
  aliases: ArtistAliasSnapshot,
  index?: ReleaseIndex
): Review | undefined {
  if (
    !index ||
    !track.albumName ||
    !c.albumName ||
    !track.durationMs ||
    !c.durationMs ||
    !Number.isSafeInteger(track.durationMs) ||
    !Number.isSafeInteger(c.durationMs) ||
    track.durationMs <= 0 ||
    c.durationMs <= 0 ||
    !track.artists.length ||
    !c.isrc ||
    unconfirmedMix(track.albumName, c.albumName)
  )
    return;
  const album = albumNames(track.albumName);
  const catalog = albumNames(c.albumName);
  const entries = entriesFor(album, index);
  if (!entries.length || !catalog.whole || !album.whole) return;
  const a = parseRecordingMetadata(track.originalName),
    b = parseRecordingMetadata(c.name);
  const source = aliasKey(a.baseTitle),
    target = aliasKey(b.baseTitle);
  if (!source || !target) return;
  const version = compareVersionRelation(a, b);
  const descriptors = identityDescriptors(b);
  // Only an omitted generic Remix can be explained by a track explicitly
  // classified as Remix on this very release, at exactly the same timing.
  const remix =
    !identityDescriptors(a).length &&
    !a.recordingFacets.length &&
    descriptors.length === 1 &&
    descriptors[0].kind === "remix" &&
    descriptors[0].raw === "remix" &&
    b.recordingFacets.join() === "remix" &&
    track.durationMs === c.durationMs;
  if (version !== "agree" && !remix) return;
  const exact = entries.filter((entry) => {
    if (!sameAlbum(catalog, entry)) return false;
    const titles = entry.titles.map((t) => parseRecordingMetadata(t));
    // Both providers explicitly agree on the named edition. A DB remaster
    // may omit it from the song name when it is part of the album name.
    const named =
      version === "agree" &&
      entry.songType === "Remaster" &&
      track.durationMs === c.durationMs &&
      descriptors.length === 1 &&
      descriptors[0].kind === "named" &&
      descriptors[0].payload.length >= 5 &&
      album.whole.endsWith(descriptors[0].payload);
    return (
      titles.some(
        (title) =>
          aliasKey(title.baseTitle) === source &&
          (compareVersionRelation(a, title) === "agree" ||
            (named && !identityDescriptors(title).length && !title.recordingFacets.length))
      ) &&
      titles.some(
        (title) =>
          aliasKey(title.baseTitle) === target &&
          (compareVersionRelation(b, title) === "agree" ||
            ((remix || named) && !identityDescriptors(title).length && !title.recordingFacets.length))
      )
    );
  });
  if (exact.length !== 1) return;
  const [entry] = exact;
  if (
    (c.trackNumber != null && c.trackNumber !== entry.track) ||
    (c.discNumber != null && c.discNumber !== entry.disc) ||
    (remix && entry.songType !== "Remix") ||
    /^(?:Instrumental|MusicPV|Mashup)$/iu.test(entry.songType ?? "")
  )
    return;
  const delta = Math.abs(track.durationMs - c.durationMs);
  // DB durations are rounded to seconds, and may describe another release.
  const seconds = entry.durationSeconds;
  if (delta > 750 && !seconds) return;
  if (delta > 3000 || (seconds && [track.durationMs, c.durationMs].some((ms) => Math.abs(seconds * 1000 - ms) > 3500)))
    return;
  const left = [
    ...track.artists,
    ...a.featuredArtists.filter((n) => !track.artists.some((s) => aliasKey(s) === aliasKey(n)))
  ];
  const pairs = credits(entry, left, c.artistName, b.featuredArtists, a.featuredArtists, aliases);
  if (!pairs) return;
  const { source: db, albumId, songId, disc, track: number } = entry;
  // The reviewer needs to distinguish billing from performance, not infer
  // that every source -> display pair represents a global alias.
  const vocalists = entry.artists.filter((a) => !a.support && isVocal(a)).map((a) => a.names[0]);
  const billedGroups = (entry.albumGroups ?? []).map((g) => g[0]);
  if (vocalists.length + billedGroups.length > 20) return;
  const trackRoles = { vocalists, billedGroups, songType: entry.songType };
  return { pairs, catalogCredit: { source: db, albumId, songId, disc, track: number }, trackRoles, remix };
}
