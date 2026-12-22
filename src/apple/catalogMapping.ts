import type { AppleCandidate } from "../types.js";
import { REVIEWED_ARTIST_ALIASES } from "./artistAliases.js";
import { aliasKey, areApprovedArtistAliases, parseRecordingMetadata, splitArtistCredits } from "./recordingMetadata.js";
import { durationSimilarity } from "./scoring.js";
import { compareVersionRelation } from "./versionSemantics.js";

/** Keep native metadata on the candidate; the result link opens the verified account entry. */
export function accountSongUrl(candidate: AppleCandidate): string | undefined {
  const { addableId, addableStorefront } = candidate;
  if (!addableId || !addableStorefront || !/^\d{1,20}$/.test(addableId) || !/^[a-z]{2}$/.test(addableStorefront))
    return candidate.url;
  return `https://music.apple.com/${addableStorefront}/song/${addableId}`;
}

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const localized = (a: string, b: string) => cjk.test(a) && !cjk.test(b) && /[a-z]/iu.test(b);
const reviewed = new Set(REVIEWED_ARTIST_ALIASES.flat().map(aliasKey));
const sameCredit = (a: string, b: string) =>
  !!aliasKey(a) && (aliasKey(a) === aliasKey(b) || areApprovedArtistAliases(a, b));

// These spellings occur on the very same Apple entries in JP and TR. Do not
// turn ambiguous short names, alternate credits or collaborations into global aliases.
const displayPairs = [
  ["iroha(sasaki)", "iroha"], // 396653930
  ["*Luna×音はつき", "*Luna×OTOHATSUKI"], // artist 1632147017
  ["わん子", "Wanko"], // 1641704931
  ["鎖那", "Sana"], // 1593554025, 1537331914
  ["のぶなが", "Nobunaga"] // 583251271
].map(([a, b]) => [aliasKey(a), aliasKey(b)]);

/** Verify a bridge, not the original selection. ISRC lookup may return several
 * releases, including reused codes. Never let a different mix or singer win
 * merely by coming first. Ignore translated titles only with exact timing. */
export function compatibleCatalogMapping(
  native: AppleCandidate,
  local: Pick<AppleCandidate, "id" | "isrc" | "name" | "artistName" | "durationMs">
): boolean {
  if (!local.id || !native.isrc || local.isrc !== native.isrc || !local.name || !local.artistName) return false;
  const a = parseRecordingMetadata(native.name);
  const b = parseRecordingMetadata(local.name);
  const exactTime = !!native.durationMs && native.durationMs === local.durationMs;
  const sameEntry = native.id === local.id && exactTime;
  const left = splitArtistCredits([native.artistName]);
  const right = splitArtistCredits([local.artistName]);
  // Apple's localized byline can omit a credited performer. Supplement only
  // the reviewed entry, never a general alias or a looser ISRC-only match.
  // https://music.apple.com/tr/song/indoor-kei-nara-track-maker/1328749466
  // credits Yunomi and Nicamoq as Performers, not just as songwriters.
  if (
    exactTime &&
    local.id === "1328749466" &&
    local.isrc === "JPV751700074" &&
    aliasKey(local.artistName) === "yunomi" &&
    aliasKey(b.baseTitle) === "indoorkeinaratrackmaker" &&
    aliasKey(a.baseTitle) === "インドア系ならトラックメイカー" &&
    left.length === 2
  )
    right.push("Nicamoq");
  const equivalent = (name: string, other: string) =>
    sameCredit(name, other) ||
    (sameEntry && displayPairs.some(([jp, en]) => aliasKey(name) === jp && aliasKey(other) === en));
  // An artist can be translated inside a named version, too. Only substitute
  // reviewed credits actually present on both sides of this exact Apple ID.
  if (sameEntry)
    for (const credit of left) {
      const alias = right.find((name) => localized(credit, name) && areApprovedArtistAliases(credit, name));
      if (alias)
        for (const descriptor of a.versionDescriptors) {
          if (descriptor.kind === "named" && descriptor.payload.startsWith(aliasKey(credit)))
            descriptor.payload = aliasKey(alias) + descriptor.payload.slice(aliasKey(credit).length);
        }
    }
  if (compareVersionRelation(a, b) !== "agree") return false;
  if (native.durationMs && local.durationMs && durationSimilarity(native.durationMs, local.durationMs) < 0.96)
    return false;
  const sameTitle = aliasKey(a.baseTitle) === aliasKey(b.baseTitle);
  if (!sameTitle && !(exactTime && localized(a.baseTitle, b.baseTitle))) return false;
  if (
    !equivalent(native.artistName, local.artistName) &&
    !(left.length === right.length && left.every((credit) => right.some((other) => equivalent(credit, other)))) &&
    !(
      sameEntry &&
      left.length === right.length &&
      localized(native.artistName, local.artistName) &&
      left.every(
        (credit, i) =>
          equivalent(credit, right[i]) ||
          (localized(credit, right[i]) && !reviewed.has(aliasKey(credit)) && !reviewed.has(aliasKey(right[i])))
      )
    )
  )
    return false;
  const nativeCredits = [...left, ...a.featuredArtists];
  const localCredits = [...right, ...b.featuredArtists];
  return (
    a.featuredArtists.every((guest) => localCredits.some((other) => equivalent(guest, other))) &&
    b.featuredArtists.every((guest) => nativeCredits.some((other) => equivalent(other, guest)))
  );
}
