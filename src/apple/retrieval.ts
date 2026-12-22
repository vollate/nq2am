import type { AppleCandidateProvenance, AppleQueryVariant, MatchPreferences, NormalizedTrack } from "../types.js";
import type { AppleSong } from "./api.js";
import { REVIEWED_ARTIST_ALIASES } from "./artistAliases.js";
import { aliasKey, normalizeRecordingText, parseRecordingMetadata, splitArtistCredits } from "./recordingMetadata.js";

export const DEFAULT_APPLE_QUERY_BUDGET = 8;

export type AppleQueryPlanItem = {
  id: string;
  variant: AppleQueryVariant;
  term: string;
  storefront: string;
  required: boolean;
  fallback: boolean;
};

export type AppleQueryPlanOptions = {
  primaryStorefront: string;
  accountStorefront?: string;
  extraNativeStorefronts?: readonly string[];
  maxPasses?: number;
};

function normalizedTerm(value: string): string {
  return normalizeRecordingText(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function appleQueryCacheKey(term: string, storefront: string): string {
  return `${storefront.trim().toLowerCase()}\u0000${normalizedTerm(term)}`;
}

// Storefront hints only, not identity evidence. A Han spelling or membership in
// a general-purpose alias catalog alone does not establish that an artist is Japanese.
const JAPANESE_CREDITS = new Set(
  [
    "米津玄師",
    "平井堅",
    "目黒将司",
    "小糸侑",
    "七海燈子",
    "高橋洋子",
    "中島美嘉",
    "雨宮天",
    "寿美菜子",
    "高田憂希",
    "高橋李依",
    "花譜",
    "可不",
    "無力P",
    "三浦透子",
    "浅場佳苗",
    "眞白桃々",
    "柚木梨沙",
    "茶太",
    "春茶",
    "黒魔",
    "光吉猛修",
    "澤野弘之",
    "SawanoHiroyuki[nZk]",
    "cosMo@暴走P",
    "LiSA",
    "YOASOBI",
    "MyGO!!!!!",
    "ReoNa",
    "Orangestar",
    "EastNewSound",
    "Aimer",
    "RADWIMPS",
    "EGOIST"
  ].map(aliasKey)
);
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const japaneseAliases = new Map<string, readonly string[]>();
for (const group of REVIEWED_ARTIST_ALIASES) {
  if (!group.some((name) => KANA.test(name) || JAPANESE_CREDITS.has(aliasKey(name)))) continue;
  for (const name of group) japaneseAliases.set(aliasKey(name), group);
}

export function trackScript(track: NormalizedTrack): "hangul" | "kana" | "han" | undefined {
  const text = `${track.originalName} ${track.artists.join(" ")} ${track.albumName ?? ""}`;
  if (/\p{Script=Hangul}/u.test(text)) return "hangul";
  if (KANA.test(text)) return "kana";
  if (/\p{Script=Han}/u.test(text)) return "han";
  return undefined;
}

export function hasKnownJapaneseCredit(track: NormalizedTrack): boolean {
  return splitArtistCredits(track.artists).some((artist) => {
    const key = aliasKey(artist);
    return JAPANESE_CREDITS.has(key) || japaneseAliases.has(key);
  });
}

function meaningfulArtists(track: NormalizedTrack, featuredArtists: string[]): string[] {
  const credits = [...track.artists, ...featuredArtists]
    .flatMap((value) =>
      value
        .normalize("NFKC")
        .replace(/\b(?:feat(?:uring)?|ft|with)\.?\b/giu, ",")
        .replace(/\s+(?:and|x)\s+/giu, ",")
        .split(/[,;&/／、，+]|\s+&\s+/u)
    )
    .map((artist) => artist.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  return credits.filter((artist) => {
    const key = normalizedTerm(artist);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function queryVariants(track: NormalizedTrack, japanese: boolean): Array<{ variant: AppleQueryVariant; term: string }> {
  const parsed = parseRecordingMetadata(track.originalName);
  const artists = meaningfulArtists(track, parsed.featuredArtists);
  const primaryArtist = artists[0] ?? "";
  const original = track.originalName.trim();
  const base = parsed.baseTitle.trim() || original;
  const cleanedPrimary = `${base} ${primaryArtist}`.trim();
  const rawPrimary = `${original} ${primaryArtist}`.trim();
  const variants: Array<{ variant: AppleQueryVariant; term: string }> = [
    { variant: "original_primary_artist", term: cleanedPrimary }
  ];
  if (japanese) {
    // Try one reviewed spelling, not every transliteration, after the required source credit.
    const key = aliasKey(primaryArtist);
    const alias = japaneseAliases.get(key)?.find((name) => aliasKey(name) !== key);
    if (alias) variants.push({ variant: "base_primary_artist", term: `${base} ${alias}`.trim() });
  }
  for (const artist of artists.slice(1, 3)) {
    variants.push({ variant: "base_additional_artist", term: `${base} ${artist}`.trim() });
  }
  if (track.albumName?.trim() && (!japanese || normalizedTerm(track.albumName) !== normalizedTerm(base))) {
    variants.push({ variant: "base_album", term: `${base} ${track.albumName}`.trim() });
  }
  if (normalizedTerm(rawPrimary) !== normalizedTerm(cleanedPrimary)) {
    variants.push({ variant: "base_primary_artist", term: rawPrimary });
  }
  variants.push({ variant: "base_title", term: base });
  return variants;
}

/**
 * Build a deterministic, normalized plan. Native-store passes come first;
 * account-store fallback entries are retained within one fixed total budget.
 */
export function buildAppleQueryPlan(track: NormalizedTrack, options: AppleQueryPlanOptions): AppleQueryPlanItem[] {
  const maxPasses = Math.max(1, Math.floor(options.maxPasses ?? DEFAULT_APPLE_QUERY_BUDGET));
  const primaryStorefront = options.primaryStorefront.trim().toLowerCase();
  const accountStorefront = (options.accountStorefront ?? primaryStorefront).trim().toLowerCase();
  const extraNatives = [
    ...new Set((options.extraNativeStorefronts ?? []).map((value) => value.trim().toLowerCase()))
  ].filter((storefront) => storefront && storefront !== primaryStorefront && storefront !== accountStorefront);
  const variants = queryVariants(track, primaryStorefront === "jp");
  const plan: Omit<AppleQueryPlanItem, "id" | "required">[] = [];
  const seen = new Set<string>();
  const accountNeeded = Boolean(accountStorefront && accountStorefront !== primaryStorefront);
  const nativeCap = Math.max(1, maxPasses - (accountNeeded ? 1 : 0));

  const append = (storefront: string, fallback: boolean, cap = maxPasses) => {
    for (const variant of variants) {
      if (plan.length >= cap || plan.length >= maxPasses) break;
      const key = appleQueryCacheKey(variant.term, storefront);
      if (!normalizedTerm(variant.term) || seen.has(key)) continue;
      seen.add(key);
      plan.push({
        variant: variant.variant,
        term: variant.term.replace(/\s+/gu, " ").trim(),
        storefront,
        fallback
      });
    }
  };

  // Reserve a slot for each remaining native store before account fallback.
  const natives = [primaryStorefront, ...extraNatives];
  for (const [index, store] of natives.entries()) {
    const remaining = natives.length - index - 1;
    append(store, false, Math.max(1, nativeCap - remaining));
  }
  // For NetEase Han, try the precise source query in both native stores
  // before broader variants. This reorders existing passes, never account fallback.
  if (track.source.provider === "netease" && (primaryStorefront === "cn" || primaryStorefront === "jp")) {
    const other = primaryStorefront === "cn" ? "jp" : "cn";
    const index = plan.findIndex((query) => query.storefront === other);
    if (index > 1) {
      const [probe] = plan.splice(index, 1);
      plan.splice(1, 0, probe);
    }
  }
  if (accountNeeded) append(accountStorefront, true);
  return plan.map((query, index) => ({ ...query, id: `q${index + 1}`, required: index === 0 }));
}

export type RetrievedAppleSong = {
  song: AppleSong;
  storefront: string;
  provenance: AppleCandidateProvenance[];
  firstSeen: number;
};

export function unionAppleSearchCandidates(
  existing: Map<string, RetrievedAppleSong>,
  songs: readonly AppleSong[],
  query: AppleQueryPlanItem,
  nextOrdinal: () => number
): RetrievedAppleSong[] {
  const added: RetrievedAppleSong[] = [];
  songs.forEach((song, rank) => {
    const key = `${query.storefront}\u0000${song.id}`;
    const provenance: AppleCandidateProvenance = {
      queryId: query.id,
      variant: query.variant,
      term: query.term,
      storefront: query.storefront,
      rank: rank + 1
    };
    const current = existing.get(key);
    if (current) {
      if (!current.provenance.some((source) => source.queryId === query.id)) current.provenance.push(provenance);
      return;
    }
    const item = { song, storefront: query.storefront, provenance: [provenance], firstSeen: nextOrdinal() };
    existing.set(key, item);
    added.push(item);
  });
  return added;
}

export function queryPlanForTrack(
  track: NormalizedTrack,
  accountStorefront: string,
  prefs: MatchPreferences,
  detectStorefront: (track: NormalizedTrack, mode: MatchPreferences["cjkDetection"]) => string | undefined
): AppleQueryPlanItem[] {
  const native = prefs.nativeSearch ? detectStorefront(track, prefs.cjkDetection) : undefined;
  const extraNativeStorefronts =
    native === "cn" || (native === "jp" && prefs.cjkDetection === "source" && track.source.provider === "netease")
      ? extraNativeStorefrontsForTrack(track)
      : [];
  const primary = native && native !== accountStorefront ? native : accountStorefront;
  return buildAppleQueryPlan(track, {
    primaryStorefront: primary,
    accountStorefront,
    extraNativeStorefronts,
    maxPasses: DEFAULT_APPLE_QUERY_BUDGET
  });
}

export function extraNativeStorefrontsForTrack(track: NormalizedTrack): string[] {
  if (trackScript(track) !== "han") return [];
  return track.source.provider === "netease" && hasKnownJapaneseCredit(track) ? ["cn"] : ["jp"];
}
