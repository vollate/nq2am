import type { AgentCandidateAssessment } from "../../src/agent/types.js";
import { REVIEWED_ARTIST_ALIASES } from "../../src/apple/artistAliases.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import {
  aliasKey,
  normalizeRecordingText,
  parseRecordingMetadata,
  splitArtistCredits
} from "../../src/apple/recordingMetadata.js";
import { albumSimilarity, durationSimilarity, unconfirmedMix } from "../../src/apple/scoring.js";
import { compareVersionRelation } from "../../src/apple/versionSemantics.js";
import type { AppleCandidate, NormalizedTrack } from "../../src/types.js";
import { castMarker, compatibleCreditShape, reviewArtists } from "./artistReview.js";
import { type AgentBatch, isAlbumEdition } from "./batchReview.js";
import { releaseCredit } from "./releaseCredits.js";
import { reviewRelease } from "./releaseReview.js";

const reviewed = REVIEWED_ARTIST_ALIASES.map((group) => new Set(group.map(aliasKey)));
const japaneseScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Only after a source recording has been validated in the native store. Apple
 * can localize both credits and titles on the very same catalog entry. This
 * verifies availability, never an artist alias or a different catalog ID. */
export function sameLocalizedEntry(
  native: AppleCandidate,
  local: AppleCandidate,
  accepted: AgentCandidateAssessment,
  mapped: AgentCandidateAssessment
): boolean {
  return (
    !!native.isrc &&
    native.isrc === local.isrc &&
    native.id === local.id &&
    accepted.blockers.length === 0 &&
    accepted.title.normalizedEqual &&
    accepted.duration.status === "agrees" &&
    native.durationMs === local.durationMs &&
    mapped.duration.status === "agrees" &&
    mapped.version === "agree" &&
    mapped.blockers.every((b) => b === "artist_identity_unknown" || b === "featured_artist_unconfirmed") &&
    // Compare parsed titles: localized main titles can retain Japanese guest
    // annotations. The caller also verifies each guest on the mapped entry.
    [
      [accepted.title.candidate, mapped.title.candidate],
      [native.artistName, local.artistName]
    ].some(([left, right]) => japaneseScript.test(left) && !japaneseScript.test(right) && /[a-z]/iu.test(right))
  );
}
/** Version kind alone cannot establish that e.g. two explicitly named remixes
 * are the same mix. The ordinary scorer's treatment of these labels is unchanged. */
export function conflictingRecordingLabels(left: string, right: string): boolean {
  const labels = (title: string) =>
    parseRecordingMetadata(title)
      .versionDescriptors.filter((d) => d.category === "recording")
      .map((d) => d.raw)
      .sort()
      .join("|");
  const a = labels(left),
    b = labels(right);
  return !!a && !!b && a !== b;
}

/** Conservative metadata gates, NOT a same-recording oracle or the ordinary matcher's score threshold. */
export function assessCandidate(
  source: NormalizedTrack,
  candidate: AppleCandidate,
  aliases: ArtistAliasSnapshot,
  accountStore: string,
  batch?: AgentBatch
): AgentCandidateAssessment {
  if (batch && batch.aliases !== aliases) throw new Error("Agent snapshot changed during review");
  const sourceTitle = parseRecordingMetadata(source.originalName);
  const candidateTitle = parseRecordingMetadata(candidate.name);
  // Preserve each source artist's whole name: splitting a band name is not membership evidence.
  const sourceArtists = [...source.artists, ...sourceTitle.featuredArtists];
  type Pair = AgentCandidateAssessment["artistIdentity"]["pairs"][number];
  let ambiguous = false;
  const credit = releaseCredit(source, candidate);
  let usedCredit = false;
  const relationship = (left: string, right: string): Pair | undefined => {
    const a = aliasKey(left),
      b = aliasKey(right);
    if (!a || !b) return;
    // Check ambiguity even when the model avoids citing the ambiguous lookup result.
    if ((aliases.groupsByKey?.get(a)?.length ?? 0) > 1 || (aliases.groupsByKey?.get(b)?.length ?? 0) > 1) {
      ambiguous = true;
      return;
    }
    if (credit?.pairs.some(([from, to]) => aliasKey(from) === a && aliasKey(to) === b)) {
      usedCredit = true;
      return { source: left, candidate: right, basis: "reviewed_release" };
    }
    if (!compatibleCreditShape(left, right)) return;
    const group = aliases.groupByKey.get(a);
    const basis =
      a === b
        ? "normalized_name"
        : reviewed.some((g) => g.has(a) && g.has(b))
          ? "reviewed_alias"
          : group !== undefined && group === aliases.groupByKey.get(b)
            ? "snapshot_alias"
            : undefined;
    return basis ? { source: left, candidate: right, basis } : undefined;
  };
  const pairs = sourceArtists.map((name) => relationship(name, candidate.artistName)).filter((p): p is Pair => !!p);
  // Japanese collabs are often a single Apple display string, e.g. A×B or
  // A vs. B. Only split on the catalog side: a band name is not a member list.
  // Preserve each explicit character-to-actor binding as one unit. The
  // ordinary parser also emits actor-only fragments for fuzzy scoring.
  const display = normalizeRecordingText(candidate.artistName);
  const credits = castMarker.test(display)
    ? display.split(/[,;&、×]|\s+(?:and|x|vs\.?)\s+/iu).map((s) => s.trim())
    : splitArtistCredits([display.replace(/×|\s+vs\.?\s+/giu, ",")]);
  if (!pairs.length && (aliases.groupsByKey?.get(aliasKey(candidate.artistName))?.length ?? 0) <= 1) {
    // Joined catalog credits may correspond to several explicitly named source artists.
    // Require support for EVERY joined credit, not just one common fragment or guest in a title.
    if (credits.length > 1) {
      const joined = credits.map((credit) => sourceArtists.map((name) => relationship(name, credit)).find((p) => !!p));
      if (joined.every((p): p is Pair => !!p) && new Set(joined.map((p) => aliasKey(p.source))).size === joined.length)
        pairs.push(...joined);
    }
  }
  const performers = [candidate.artistName, ...credits, ...candidateTitle.featuredArtists];
  const requestedGuestMissing = sourceTitle.featuredArtists.some(
    (guest) => !performers.some((name) => relationship(guest, name))
  );
  // NetEase often puts the singer in the artists list while Apple uses
  // '(feat. ...)' in the title. Shared producer + different singer is unsafe.
  const otherGuests =
    candidateTitle.featuredArtists.length > 0 &&
    candidateTitle.featuredArtists.some((guest) => !sourceArtists.some((name) => relationship(name, guest)));
  const hasPrincipal = pairs.some((pair) => source.artists.includes(pair.source));
  const switchedRoles =
    sourceTitle.featuredArtists.length > 0 &&
    candidateTitle.featuredArtists.length > 0 &&
    (sourceTitle.featuredArtists.some(
      (name) => !candidateTitle.featuredArtists.some((guest) => relationship(name, guest))
    ) ||
      candidateTitle.featuredArtists.some(
        (guest) => !sourceTitle.featuredArtists.some((name) => relationship(name, guest))
      ));
  const missingCredit = requestedGuestMissing || otherGuests || switchedRoles;
  const artistStatus = hasPrincipal ? "supported" : ambiguous ? "ambiguous" : "unknown";
  const normalizedEqual =
    !!aliasKey(sourceTitle.baseTitle) && aliasKey(sourceTitle.baseTitle) === aliasKey(candidateTitle.baseTitle);
  // Some Japanese cover projects put the version explicitly on the album,
  // while Apple also puts (Cover) on the individual track. This is not a
  // general exemption for covers, different releases, voices or mixes.
  const coverRelease =
    sourceTitle.recordingFacets.length === 0 &&
    candidateTitle.recordingFacets.includes("cover") &&
    /(?:^|[\s・:：-])(?:カバー(?:アルバム|企画)?|cover album)(?:$|[\s・:：-])/iu.test(source.albumName ?? "") &&
    normalizedEqual &&
    artistStatus === "supported" &&
    !!source.durationMs &&
    source.durationMs === candidate.durationMs &&
    albumSimilarity(source.albumName, candidate.albumName) === 1;
  const version = conflictingRecordingLabels(source.originalName, candidate.name)
    ? "conflict"
    : compareVersionRelation(
        coverRelease ? { ...sourceTitle, recordingFacets: ["cover"] } : sourceTitle,
        candidateTitle
      );
  const hasDurations =
    typeof source.durationMs === "number" &&
    Number.isFinite(source.durationMs) &&
    source.durationMs > 0 &&
    typeof candidate.durationMs === "number" &&
    Number.isFinite(candidate.durationMs) &&
    candidate.durationMs > 0;
  const similarity = hasDurations ? durationSimilarity(source.durationMs, candidate.durationMs) : null;
  // Reuse the existing scorer's "duration agrees" boundary. Missing duration is unknown, not a conflict.
  const durationStatus = similarity === null ? "unknown" : similarity >= 0.96 ? "agrees" : "mismatch";
  const mix = unconfirmedMix(source.albumName, candidate.albumName);
  const eligible =
    durationStatus === "agrees" && !mix && !!candidate.isrc && /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/u.test(candidate.isrc);
  const edition = eligible && version === "named_omit" && isAlbumEdition(batch, source, candidate);
  const uncoveredArtist =
    source.artists.length > 1 &&
    source.artists.some((name) => !performers.some((performer) => relationship(name, performer)));
  const needsCredits = !hasPrincipal || missingCredit || uncoveredArtist;
  const contextual =
    eligible && needsCredits && normalizedEqual && version === "agree"
      ? reviewArtists(source, candidate, aliases)
      : undefined;
  const catalog =
    eligible && !contextual && (needsCredits || version !== "agree")
      ? reviewRelease(source, candidate, aliases, batch?.index)
      : undefined;
  const credited = !!(contextual || catalog || edition);
  const effectivePairs =
    catalog?.pairs ??
    contextual?.pairs ??
    (edition
      ? [
          {
            source: source.artists[0],
            candidate: candidate.artistName,
            basis: "anchored_name" as const
          }
        ]
      : pairs);
  const anchors = edition
    ? [
        "Album name is the version label",
        "Distinct song on both albums has the same label and timing offset (within 20 ms)"
      ]
    : contextual?.anchors;
  const blockers: string[] = [];
  if (!credited && !hasPrincipal) blockers.push(`artist_identity_${artistStatus}`);
  if (!credited && (missingCredit || (uncoveredArtist && hasPrincipal && !usedCredit)))
    blockers.push("featured_artist_unconfirmed");
  if (version === "conflict" && !catalog?.remix) blockers.push("recording_version_conflict");
  if ((version === "named_omit" || version === "structural_omit") && !edition)
    blockers.push("recording_version_unconfirmed");
  if (mix) blockers.push("continuous_mix_unconfirmed");
  if (durationStatus === "mismatch") blockers.push("duration_mismatch");
  return {
    title: {
      source: sourceTitle.baseTitle,
      candidate: candidateTitle.baseTitle,
      normalizedEqual
    },
    artistIdentity: {
      status: credited ? "supported" : artistStatus,
      pairs: effectivePairs.slice(0, 20),
      snapshotVersion: aliases.refreshedAt ?? null,
      ...(anchors ? { anchors } : {}),
      ...(catalog ? { catalogCredit: catalog.catalogCredit, trackRoles: catalog.trackRoles } : {}),
      ...(!credited && usedCredit && credit ? { releaseCredit: { source: credit.source, pairs: credit.pairs } } : {})
    },
    version: catalog?.remix || edition ? "agree" : version,
    ...(catalog?.remix ? { versionBasis: "catalog_remix" as const } : {}),
    ...(edition ? { versionBasis: "release_edition" as const } : {}),
    ...(coverRelease && version === "agree" ? { versionBasis: "cover_release" as const } : {}),
    duration: {
      status: durationStatus,
      deltaMs: hasDurations ? Math.abs(source.durationMs! - candidate.durationMs!) : null,
      similarity
    },
    accountAvailability: candidate.storefront === accountStore ? "account_candidate" : "requires_verification",
    blockers
  };
}
