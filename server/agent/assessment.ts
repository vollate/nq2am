import type { AgentCandidateAssessment } from "../../src/agent/types.js";
import { REVIEWED_ARTIST_ALIASES } from "../../src/apple/artistAliases.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { aliasKey, parseRecordingMetadata, splitArtistCredits } from "../../src/apple/recordingMetadata.js";
import { durationSimilarity } from "../../src/apple/scoring.js";
import { compareVersionRelation } from "../../src/apple/versionSemantics.js";
import type { AppleCandidate, NormalizedTrack } from "../../src/types.js";

const reviewed = REVIEWED_ARTIST_ALIASES.map((group) => new Set(group.map(aliasKey)));
/** Conservative metadata gates, NOT a same-recording oracle or the ordinary matcher's score threshold. */
export function assessCandidate(
  source: NormalizedTrack,
  candidate: AppleCandidate,
  aliases: ArtistAliasSnapshot,
  accountStore: string
): AgentCandidateAssessment {
  const sourceTitle = parseRecordingMetadata(source.originalName);
  const candidateTitle = parseRecordingMetadata(candidate.name);
  // Preserve each source artist's whole name: splitting a band name is not membership evidence.
  const sourceArtists = [...source.artists, ...sourceTitle.featuredArtists];
  type Pair = AgentCandidateAssessment["artistIdentity"]["pairs"][number];
  let ambiguous = false;
  const relationship = (left: string, right: string): Pair | undefined => {
    const a = aliasKey(left),
      b = aliasKey(right);
    if (!a || !b) return;
    // Check ambiguity even when the model avoids citing the ambiguous lookup result.
    if ((aliases.groupsByKey?.get(a)?.length ?? 0) > 1 || (aliases.groupsByKey?.get(b)?.length ?? 0) > 1) {
      ambiguous = true;
      return;
    }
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
  if (!pairs.length && (aliases.groupsByKey?.get(aliasKey(candidate.artistName))?.length ?? 0) <= 1) {
    // Joined catalog credits may correspond to several explicitly named source artists.
    // Require support for EVERY joined credit, not just one common fragment or guest in a title.
    const credits = splitArtistCredits([candidate.artistName]);
    if (credits.length > 1) {
      const joined = credits.map((credit) => sourceArtists.map((name) => relationship(name, credit)).find((p) => !!p));
      if (joined.every((p): p is Pair => !!p)) pairs.push(...joined);
    }
  }
  const artistStatus = pairs.length ? "supported" : ambiguous ? "ambiguous" : "unknown";
  const version = compareVersionRelation(sourceTitle, candidateTitle);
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
  const blockers: string[] = [];
  if (artistStatus !== "supported") blockers.push(`artist_identity_${artistStatus}`);
  if (version === "conflict") blockers.push("recording_version_conflict");
  if (durationStatus === "mismatch") blockers.push("duration_mismatch");
  return {
    title: {
      source: sourceTitle.baseTitle,
      candidate: candidateTitle.baseTitle,
      normalizedEqual: aliasKey(sourceTitle.baseTitle) === aliasKey(candidateTitle.baseTitle)
    },
    artistIdentity: { status: artistStatus, pairs: pairs.slice(0, 20), snapshotVersion: aliases.refreshedAt ?? null },
    version,
    duration: {
      status: durationStatus,
      deltaMs: hasDurations ? Math.abs(source.durationMs! - candidate.durationMs!) : null,
      similarity
    },
    accountAvailability: candidate.storefront === accountStore ? "account_candidate" : "requires_verification",
    blockers
  };
}
