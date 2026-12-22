import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { aliasKey, normalizeRecordingText, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import { unconfirmedMix } from "../../src/apple/scoring.js";
import { compareVersionRelation } from "../../src/apple/versionSemantics.js";
import type { AppleCandidate, ParsedRecordingMetadata } from "../../src/types.js";

const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const localized = (from: string, to: string) =>
  japanese.test(from) && /\p{Script=Latin}/u.test(to) && !/(?!\p{Script=Latin})\p{L}/u.test(to);

function sameEntry(a: AppleCandidate, b: AppleCandidate): boolean {
  const date = a.releaseDate;
  return (
    a.storefront === "jp" &&
    !!b.storefront &&
    b.storefront !== "jp" &&
    /^[a-z]{2}$/u.test(b.storefront) &&
    typeof a.id === "string" &&
    /^\S+$/u.test(a.id) &&
    a.id === b.id &&
    !!a.isrc &&
    /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/u.test(a.isrc) &&
    a.isrc === b.isrc &&
    !!a.durationMs &&
    Number.isSafeInteger(a.durationMs) &&
    a.durationMs > 0 &&
    a.durationMs === b.durationMs &&
    !!date &&
    date === b.releaseDate &&
    /^\d{4}-\d{2}-\d{2}$/u.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date &&
    !(a.contentRating && b.contentRating && a.contentRating !== b.contentRating) &&
    !unconfirmedMix(a.albumName, b.albumName)
  );
}

// A narrow Hepburn spelling, not fuzzy phonetics. Unknown characters (including
// kanji), unsupported small kana and malformed gemination fail closed.
const syllables = new Map<string, string>();
for (const [kana, sounds] of [
  ["あいうえお", "a i u e o"],
  ["かきくけこがぎぐげご", "ka ki ku ke ko ga gi gu ge go"],
  ["さしすせそざじずぜぞ", "sa shi su se so za ji zu ze zo"],
  ["たちつてとだぢづでど", "ta chi tsu te to da ji zu de do"],
  ["なにぬねの", "na ni nu ne no"],
  ["はひふへほばびぶべぼぱぴぷぺぽ", "ha hi fu he ho ba bi bu be bo pa pi pu pe po"],
  ["まみむめもやゆよ", "ma mi mu me mo ya yu yo"],
  ["らりるれろわをんゔ", "ra ri ru re ro wa wo n vu"]
]) {
  const row = sounds.split(" ");
  for (let i = 0; i < kana.length; i++) syllables.set(kana[i], row[i]);
}

function romanize(value: string): string | undefined {
  const kana = value.replace(/[ァ-ヶ]/gu, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  let out = "";
  for (let i = 0; i < kana.length; i++) {
    if (kana[i] === "ー" && /[aeiou]$/u.test(out)) {
      out += out.at(-1);
      continue;
    }
    const doubled = kana[i] === "っ";
    if (doubled) i++;
    let sound = syllables.get(kana[i]);
    if (!sound) return;
    const small = "ゃゅょ".indexOf(kana[i + 1]);
    if (small !== -1) {
      if (!/^[a-z]+i$/u.test(sound)) return;
      sound = sound.slice(0, -1) + (/^(shi|chi|ji)$/u.test(sound) ? "" : "y") + "auo"[small];
      i++;
    }
    if (doubled) {
      if (!/^[bcdfghjkmprstz]/u.test(sound)) return;
      out += sound.startsWith("ch") ? "t" : sound[0];
    }
    if (out.endsWith("n") && /^[aeiouy]/u.test(sound)) return; // would require an explicit syllable boundary
    out += sound;
  }
  return out;
}

function groups(key: string, aliases: ArtistAliasSnapshot): readonly number[] {
  const reverse = aliases.groupsByKey?.get(key);
  if (reverse) return reverse;
  const id = aliases.groupByKey.get(key);
  return id === undefined ? [] : [id];
}

// A shared spelling in two different entities is NOT a path between them.
function oneSharedGroup(a: string, b: string, aliases: ArtistAliasSnapshot): boolean {
  const right = groups(b, aliases);
  const shared = groups(a, aliases).filter((id) => right.includes(id));
  if (shared.length !== 1) return false;
  const names = aliases.namesByGroup?.get(shared[0]);
  return !aliases.namesByGroup || !!(names?.includes(a) && names.includes(b));
}

type Proof = "anchor" | "conditional" | "consensus" | "unchanged";

function proveName(from: string, to: string, aliases: ArtistAliasSnapshot): Proof | undefined {
  const a = aliasKey(from);
  const b = aliasKey(to);
  if (!a || !b) return;
  if (from === to) return a.length >= 3 ? "anchor" : "unchanged";
  if (!localized(from, to) || a.length < 2 || b.length < 4) return;

  const left = groups(a, aliases);
  const right = groups(b, aliases);
  const spelling = romanize(from);
  const phonetic = a.length >= 3 && b.length >= 5 && spelling === b;
  if (left.length && right.length) {
    if (!oneSharedGroup(a, b, aliases)) {
      // Very common keys are excluded from catalog group merging. Repeated
      // entries can attest a spelling (NOT an entity) only if every native
      // group gives exactly that Latin name, with no other reading. Require
      // two additional credits below, not just the common producer.
      if (left.length < 2) return;
      const unanimous = left.every((id) => {
        const names = aliases.namesByGroup?.get(id);
        return (
          right.includes(id) &&
          names?.includes(a) &&
          names.includes(b) &&
          names.every((key) => key === a || key === b || romanize(key) === b)
        );
      });
      return unanimous ? "consensus" : undefined;
    }
    if (left.length === 1 && right.length === 1) return "anchor";
    // Two homonyms need phonetic corroboration AND a separate, strong credit.
    // An omitted long vowel is never independent evidence of identity.
    if (left.length > 1 && right.length > 1) {
      if (a.length < 3 || (spelling !== b && spelling?.replace(/([ou])u/gu, "$1") !== b)) return;
      return "conditional";
    }
    return phonetic ? "anchor" : "conditional";
  }
  if (left.length > 1 || right.length > 1) return;
  if (phonetic) return "anchor";

  // Only reverse a complete two-word display name, and never override an
  // existing, different identity for its original spelling.
  const words = to.match(/^([a-z]{3,}) ([a-z]{3,})$/u);
  if (!right.length && words && oneSharedGroup(a, words[2] + words[1], aliases)) return "conditional";

  // For an unindexed mixed-script name, require the ENTIRE kana run to
  // transcribe, and both parts (including the Han reading) to be attested.
  // No partial-name edge, wildcard reading or inferred alias survives this call.
  const parts = from.match(/^(\p{Script=Han}+)([ぁ-ゖァ-ヶー]+)$/u);
  if (!left.length && !right.length && parts) {
    const suffix = romanize(parts[2]);
    if (
      suffix &&
      suffix.length >= 6 &&
      b.length >= suffix.length + 3 &&
      b.endsWith(suffix) &&
      oneSharedGroup(parts[2], suffix, aliases) &&
      oneSharedGroup(aliasKey(parts[1]), b.slice(0, -suffix.length), aliases)
    )
      return "conditional";
  }
}

type Credit = { name: string; actor?: string; guest: boolean };

// Preserve multiplicity, roles and character → actor bindings. The ordinary
// parser flattens/deduplicates credits, which cannot establish a bijection.
function display(candidate: AppleCandidate, aliases: ArtistAliasSnapshot) {
  if (typeof candidate.name !== "string" || typeof candidate.artistName !== "string") return;
  const guests: string[] = [];
  const extract = (_: string, names: string) => {
    guests.push(names.trim());
    return " ";
  };
  const stripGuests = (text: string) =>
    normalizeRecordingText(text)
      .replace(/[[{【]/gu, "(")
      .replace(/[\]}】]/gu, ")")
      .replace(/\(\s*(?:feat(?:uring)?|ft|with)(?:[.:]\s*|\s+)((?:[^()]|\([^()]*\))*)\)/gu, extract)
      .replace(/\b(?:feat(?:uring)?|ft|with)(?:[.:]\s*|\s+)(.*)$/u, extract)
      .trim();
  const title = parseRecordingMetadata(stripGuests(candidate.name));
  const principal = stripGuests(candidate.artistName);
  const unparsed = /\b(?:feat(?:uring)?|ft|c\.?v)\b|\b(?:vo|vocals?)\s*[:.]|歌(?:唱|手)?\s*:/u;
  if (!aliasKey(title.baseTitle) || title.featuredArtists.length || unparsed.test(title.baseTitle)) return;

  const credits: Credit[] = [];
  const seen = new Set<string>();
  for (const [i, list] of [principal, ...guests].entries()) {
    for (const item of list.split(/[,;&、・×]|\s+(?:and|x|vs\.?)\s+/u)) {
      const text = item.trim();
      // A decorated stage name can contain a slash. Require the whole indexed
      // spelling; ordinary A/B, A+B and all explicit joint billings still split.
      const marker = text.match(/^\p{S}(\p{L})\/[^+/\s]+$/u);
      const stage = marker && !japanese.test(marker[1]) && groups(aliasKey(text), aliases).length;
      for (const value of stage ? [text] : text.split(/\/|(?<!^)\+/u)) {
        const match = value.trim().match(/^([^()]+?)(?:\s*\(\s*c\.?v\.?\s*:?\s*([^()]+)\))?$/u);
        if (!match || unparsed.test(match[1]) || (match[2] && !aliasKey(match[2]))) return;
        const key = aliasKey(match[1]);
        if (!key || seen.has(key)) return; // a repeated name cannot stand in for another credited artist
        seen.add(key);
        credits.push({ name: match[1].trim(), actor: match[2]?.trim(), guest: i !== 0 });
        if (credits.length > 64) return;
      }
    }
  }
  return { title, credits };
}

function proveCredit(a: Credit, b: Credit, aliases: ArtistAliasSnapshot): Proof | undefined {
  if (a.guest !== b.guest || !!a.actor !== !!b.actor) return;
  const name = proveName(a.name, b.name, aliases);
  if (!name || !a.actor || !b.actor) return name;
  const actor = proveName(a.actor, b.actor, aliases);
  if (!actor) return;
  if (actor === "consensus" || name === "consensus") return "consensus";
  if (actor === "conditional" || name === "conditional") return "conditional";
  return actor === "anchor" ? actor : name;
}

function versionLabels(title: ParsedRecordingMetadata): string {
  // The normal version comparison deliberately ignores release labels and the
  // payload of a remix/live descriptor. Do not equate two different named mixes.
  const labels = title.versionDescriptors
    .filter((d) => d.category === "recording" || d.category === "release")
    .map((d) => d.raw);
  return [...title.structuralFacets, ...title.releaseFacets, ...labels].sort().join("|");
}

/** Agent-only proof for a real account ISRC result AFTER native recording
 * validation. This does not select a song, infer availability or publish aliases. */
export function reviewLocalizedMapping(
  native: AppleCandidate,
  local: AppleCandidate,
  aliases: ArtistAliasSnapshot
): boolean {
  if (!sameEntry(native, local)) return false;
  const a = display(native, aliases);
  const b = display(local, aliases);
  if (!a || !b || a.credits.length !== b.credits.length) return false;
  if (compareVersionRelation(a.title, b.title) !== "agree" || versionLabels(a.title) !== versionLabels(b.title))
    return false;
  let translated = a.title.baseTitle !== b.title.baseTitle;
  if (translated) {
    if (!localized(a.title.baseTitle, b.title.baseTitle)) return false;
    // An unparsed annotation is not part of a free title translation.
    const extra = /[()]|\b(?:mix|edit|inst|sped up|slowed|nightcore|remaster(?:ed)?|ver(?:sion)?)\b/u;
    if (extra.test(a.title.baseTitle) || extra.test(b.title.baseTitle)) return false;
  }

  // A unique perfect matching always has a forced edge. Removing just those
  // edges avoids both greedy reuse and choosing arbitrarily on a cycle.
  let anchors = 0;
  let required = 0;
  let rows = a.credits.map((source) =>
    b.credits.flatMap((target) => {
      const proof = proveCredit(source, target, aliases);
      return proof ? [{ source, target, proof }] : [];
    })
  );
  while (rows.length) {
    const i = rows.findIndex((row) => row.length <= 1);
    if (i === -1 || !rows[i].length) return false;
    const { source, target, proof } = rows.splice(i, 1)[0][0];
    translated ||= source.name !== target.name || source.actor !== target.actor;
    if (proof === "anchor") anchors++;
    if (proof === "conditional") required = Math.max(required, 1);
    if (proof === "consensus") required = 2;
    rows = rows.map((row) => row.filter((edge) => edge.target !== target));
  }
  return translated && anchors >= required;
}
