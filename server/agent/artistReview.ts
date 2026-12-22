import type { AgentCandidateAssessment } from "../../src/agent/types.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { aliasKey, normalizeRecordingText, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import { unconfirmedMix } from "../../src/apple/scoring.js";
import { compareVersionRelation } from "../../src/apple/versionSemantics.js";
import type { AppleCandidate, NormalizedTrack } from "../../src/types.js";

export type ArtistReview = {
  pairs: AgentCandidateAssessment["artistIdentity"]["pairs"];
  anchors: string[];
};

type Reverse = NonNullable<ArtistAliasSnapshot["groupsByKey"]>;
type Credit = { name: string; key: string; groups: readonly number[]; guest: boolean };
type Pair = ArtistReview["pairs"][number];

const MAX_DURATION_DELTA_MS = 1000;
const MAX_RARE_GROUPS = 3;
const releaseSuffix = /\s*-\s*(single|ep)$/u;
const variant =
  /\b(?:covers?|remix(?:es|ed)?|mix|mixed|medley|mashup|bootleg|karaoke|instrumental|inst|off[ _-]?vocal|live)\b|串[烧燒]|混音|伴奏|翻唱|[现現][场場]|カバー|ミックス|メドレー|カラオケ|インスト/iu;
const featureLabel = /\b(?:feat(?:uring)?|ft|with)\b/iu;
export const castMarker = /[(（[【]\s*c\.?v\b/iu;
const jointMarker = /[,;&、×]|\s+(?:and|x|vs\.?)\s+/iu;

/** Compact keys erase separators. A whole ensemble or cast is not an alias
 * for a list of performers just because their compact keys coincide. */
export function compatibleCreditShape(left: string, right: string): boolean {
  const a = normalizeRecordingText(left),
    b = normalizeRecordingText(right);
  return a === b || !(jointMarker.test(a) || jointMarker.test(b) || castMarker.test(a) || castMarker.test(b));
}

function releaseEvidence(track: NormalizedTrack, candidate: AppleCandidate): "album" | "single" | undefined {
  const a = track.durationMs;
  const b = candidate.durationMs;
  if (!a || !b || !Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return;
  if (Math.abs(a - b) > MAX_DURATION_DELTA_MS) return;
  if (!track.albumName || !candidate.albumName || unconfirmedMix(track.albumName, candidate.albumName)) return;
  const source = parseRecordingMetadata(track.originalName);
  const apple = parseRecordingMetadata(candidate.name);
  const title = aliasKey(source.baseTitle);
  if (!title || title !== aliasKey(apple.baseTitle) || compareVersionRelation(source, apple) !== "agree") return;
  if (source.recordingFacets.length || apple.recordingFacets.length) return;
  const fields = [track.originalName, candidate.name, track.albumName, candidate.albumName];
  if (fields.some((s) => variant.test(normalizeRecordingText(s)))) return;

  const from = normalizeRecordingText(track.albumName);
  const to = normalizeRecordingText(candidate.albumName);
  const fromType = from.match(releaseSuffix)?.[1];
  const toType = to.match(releaseSuffix)?.[1];
  if (fromType && toType && fromType !== toType) return;
  const leftAlbum = from.replace(releaseSuffix, "");
  const rightAlbum = to.replace(releaseSuffix, "");
  const left = aliasKey(leftAlbum);
  const right = aliasKey(rightAlbum);
  if (!left || !right || /^(?:single|ep|unknownalbum)$/u.test(left)) return;
  // Never strip arbitrary album annotations: an Apple single can repeat its own
  // credited title, but a different guest, edition or compilation is not that single.
  const ownLeft = left === title || leftAlbum === normalizeRecordingText(track.originalName);
  const ownRight = right === title || rightAlbum === normalizeRecordingText(candidate.name);
  if (ownLeft && ownRight && (left === right || toType)) return "single";
  if (featureLabel.test(from) || featureLabel.test(to)) return;
  if (left === right && !ownLeft && !ownRight) return "album";
}

// Keep punctuation in artist names for homonym checks. A compact alias key alone
// cannot distinguish an initialism, two joined performers and one stage name.
function spelling(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function splitDisplay(text: string, wholeNames: ReadonlySet<string>): string[] {
  if (wholeNames.has(spelling(text))) return [text.trim()];
  return text.split(/[,;、&×]|\s+(?:and|x|vs\.?)\s+/iu).flatMap((part) => {
    const name = part.trim();
    // '+' and '/' can belong to a single symbolic stage name, including
    // inside a longer comma-separated guest list. Never split a source artist.
    if (wholeNames.has(spelling(name)) || /^\+\S+$/u.test(name)) return [name];
    return name.split(/[+/]/u).map((s) => s.trim());
  });
}

// Read whole feature clauses before splitting: a pre-split list loses the
// distinction between an artist containing punctuation and several guests.
// Only bracketed "with" is an explicit feature, not ordinary title prose.
function credits(value: string, wholeNames: ReadonlySet<string>) {
  const guests: string[] = [];
  const main = value
    .normalize("NFKC")
    .replace(
      /(?:\b(?:feat(?:uring)?|ft)|(?<=[([{【]\s*)with)(?:\.\s*|\s+)([^()[\]{}【】]+?)(?=$|\s+[-–—]\s+|\s*[)\]】}])/giu,
      (_, names: string) => {
        guests.push(...splitDisplay(names, wholeNames));
        return "";
      }
    )
    .replace(/[([{【]\s*[)\]}】]/gu, "")
    .trim();
  if (!main || featureLabel.test(main) || guests.some((guest) => featureLabel.test(guest))) return;
  return { main, guests };
}

function roster(main: string[], guests: string[], reverse: Reverse): Credit[] | undefined {
  const names = new Map<string, Credit>();
  for (const [index, name] of [...main, ...guests].entries()) {
    const key = aliasKey(name);
    if (!key || /^(?:variousartists|unknownartist|群星|佚名)$/u.test(key)) return;
    const guest = index >= main.length;
    const seen = names.get(key);
    // Only deduplicate an exact repetition across list and title. Two
    // homonyms on the same roster must not collapse to one performance.
    if (seen) {
      if (!guest || seen.guest || spelling(seen.name) !== spelling(name)) return;
      seen.guest = true;
    } else names.set(key, { name, key, groups: reverse.get(key) ?? [], guest });
  }
  return [...names.values()];
}

function pairBasis(left: Credit, right: Credit, ids: ReadonlySet<number>): Pair["basis"] | undefined {
  if (!compatibleCreditShape(left.name, right.name)) return;
  if (left.key === right.key) {
    if (spelling(left.name) !== spelling(right.name)) return;
    return left.groups.length > 1 ? "anchored_name" : "normalized_name";
  }
  // Inspect ALL reverse ids, not the alias tool's bounded presentation or
  // the compact forward map (which deliberately omits contested names).
  const intersection = right.groups.filter((id) => ids.has(id));
  if (intersection.length !== 1) return;
  return left.groups.length === 1 && right.groups.length === 1 ? "snapshot_alias" : "anchored_alias";
}

/** Release-local evidence only. No alias is learned and no ordinary match is changed. */
export function reviewArtists(
  track: NormalizedTrack,
  candidate: AppleCandidate,
  aliases: ArtistAliasSnapshot
): ArtistReview | undefined {
  const reverse = aliases.groupsByKey;
  if (!reverse || !track.artists.length) return;
  const release = releaseEvidence(track, candidate);
  if (!release) return;

  const wholeNames = new Set(track.artists.map(spelling));
  const sourceTitle = credits(track.originalName, wholeNames);
  if (!sourceTitle) return;
  const source = roster(track.artists, sourceTitle.guests, reverse);
  if (!source || source.length > 20) return;
  for (const name of sourceTitle.guests) wholeNames.add(spelling(name));
  const display = credits(candidate.artistName, wholeNames);
  const title = credits(candidate.name, wholeNames);
  if (!display || !title) return;
  const apple = roster(splitDisplay(display.main, wholeNames), [...display.guests, ...title.guests], reverse);
  if (!apple || source.length !== apple.length) return;

  // Require one counterpart in both directions. Never choose by credit order
  // or let one common producer/guest account for several members of a lineup.
  const used = new Set<Credit>();
  const matches = [];
  for (const left of source) {
    const ids = new Set(left.groups);
    const options = apple.filter((right) => left.key === right.key || right.groups.some((id) => ids.has(id)));
    if (options.length !== 1 || used.has(options[0])) return;
    const right = options[0];
    const basis = pairBasis(left, right, ids);
    if (!basis) return;
    used.add(right);
    matches.push({ left, right, basis });
  }
  const principals = matches.filter(({ left, right }) => !left.guest && !right.guest);
  if (!principals.length) return;
  if (!matches.some(({ basis }) => basis === "anchored_alias" || basis === "anchored_name")) return;
  // Moving guests to a joint billing is common, swapping explicit guests is not.
  if (matches.some((m) => m.left.guest && !m.right.guest) && matches.some((m) => m.right.guest && !m.left.guest))
    return;

  const anchors: string[] = [];
  let voiceAnchor = false;
  for (const { left, right, basis } of matches) {
    if (left.groups.length === 1 && right.groups.length === 1) {
      anchors.push(`unambiguous credit: ${left.name} = ${right.name}`);
    } else if (
      basis === "anchored_alias" &&
      release === "album" &&
      left.groups.length <= MAX_RARE_GROUPS &&
      right.groups.length <= MAX_RARE_GROUPS
    ) {
      // A title repeated as its own album is not independent corroboration.
      // A tiny, uniquely intersecting pair of different names on a distinct
      // matching album can stand alone; a homonymous spelling never can.
      anchors.push(`unique rare alias on same album: ${left.name} = ${right.name}`);
    } else continue;
    if (left.guest || right.guest) voiceAnchor = true;
  }
  // For an exact single, two different co-principals AND a separately
  // repeated, explicit guest supply independent full-name witnesses even
  // when the unambiguous co-principal has no alternative spelling on file.
  // No nickname, role swap, inferred guest, or duration tolerance here.
  if (
    !anchors.length &&
    release === "single" &&
    track.durationMs === candidate.durationMs &&
    principals.length >= 2 &&
    principals.some(({ left }) => left.groups.length === 0 && left.key.length >= 4) &&
    matches.every(({ left, right }) => spelling(left.name) === spelling(right.name) && left.guest === right.guest) &&
    matches.some(
      ({ left }) => left.guest && left.key.length >= 4 && track.artists.some((n) => spelling(n) === spelling(left.name))
    )
  ) {
    anchors.push("exact joint byline", "same explicit guest on single");
  }
  if (!anchors.length) return;
  // A producer in common is not a witness to the identity of a homonymous singer.
  const homonymousGuest = matches.some((m) => m.basis === "anchored_name" && (m.left.guest || m.right.guest));
  if (homonymousGuest && principals.length === 1 && !voiceAnchor) return;
  return {
    pairs: matches.map(({ left, right, basis }) => ({ source: left.name, candidate: right.name, basis })),
    anchors
  };
}
