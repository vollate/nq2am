import { aliasKey, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import { compactAlbumText } from "../../src/apple/scoring.js";
import { compareVersionRelation } from "../../src/apple/versionSemantics.js";
import type { AppleCandidate, NormalizedTrack } from "../../src/types.js";

// A credited singer, character, circle or producer is not a general artist
// alias. These links only apply to the documented title on the named release.
// Never infer a relationship from shared group membership or a partial name.
type Credit = {
  album: string;
  title: string;
  catalogTitle?: string;
  localized?: { album: string; title: string; pairs: [string, string][] };
  principal?: string;
  guest?: string;
  pairs: [string, string][];
  source: string;
  albumSearch?: string;
};

// ENS-0021 track order and vocals; localized track titles from Apple's
// LimitedDimension (JP 915356960 / TR 915355310). The releases can have
// different ISRCs, so search the actual account catalog, not just JP by ISRC.
const dimension: [string, string, string][] = [
  ["ゴーイングmyフューチャー！", "Going My Future", "夕月椿"],
  ["願望浸蝕前夜祭", "Ganbou Sinshoku Zenyasai", "Cryu"],
  ["紫色-siiro-", "Siiro", "紫咲ほたる"],
  ["initiatory", "Initiatory", "びびあん"],
  ["遠い星の君へ", "Tooi Hoshino Kimihe", "黒崎朔夜"],
  ["macaron", "Macaron", "夕月椿"],
  ["Limited Dimension", "Limited Dimension", "茶太"],
  ["ことのは", "Kotonoha", "紫咲ほたる"],
  ["甘い旅路", "Amaitabiji", "クボタン"],
  ["ある夕暮れの物語", "Aruyuugurenomonogatari", "柿チョコ"]
];
// ENS-0033: Japanese title and credited vocalist in official track order;
// localized titles on Apple Music JP 915356076 / TR 915354630.
const infect: [string, string, string][] = [
  ["曼珠沙華", "Licorice", "紫咲ほたる"],
  ["spoiler", "Spoiler", "miko"],
  ["Same Nightmare", "Same Nightmare", "花咲あんな"],
  ["Error Message", "Error Message", "紫咲ほたる"],
  ["角砂糖", "Cube Sugar", "花咲あんな"],
  ["camellia", "Camellia", "夕月椿"],
  ["LOVE≠discommunication", "Love Not Equal to Discommunication", "茶々"],
  ["BLUE SKY", "Blue Sky", "茶太"],
  ["形のない花", "katachinonaihana", "綾瀬理恵"],
  ["nighty-night", "Nighty-Night", "夕月椿"]
];
function circleRelease(album: string, source: string, tracks: typeof dimension, albumSearch = album): Credit[] {
  return tracks.map(([title, catalogTitle, vocalist]) => ({
    album,
    title,
    catalogTitle,
    pairs: [[vocalist, "EastNewSound"]],
    source,
    albumSearch
  }));
}
const releases: Credit[] = [
  ...circleRelease("Limited Dimension", "https://e-ns.net/ens-0021/", dimension, "Limited Dimension EastNewSound"),
  ...circleRelease("Infect Paranoia", "https://e-ns.net/ens-0033/", infect),
  {
    album: "きらら トリビュート コレクション「結束バンドの歌ってみた」",
    title: "Daydream café",
    pairs: [["水野朔", "山田リョウ"]],
    source: "https://bocchi.rocks/kessokuband/discography/?article_id=kirara"
  },
  {
    album: "シンラトライアングル",
    title: "ウェルカムティーフレンド",
    pairs: [
      ["あよ", "森羅万象"],
      ["lily-an", "Liz Triangle"]
    ],
    // Localized album and joint billing on the corresponding Apple TR release.
    localized: {
      album: "Shinra Triangle",
      title: "Welcome Tea Friend",
      pairs: [
        ["あよ", "Shinrabansho"],
        ["lily-an", "Liz Triangle"]
      ]
    },
    source: "https://shinrabansho-music.com/ST/"
  },
  {
    album: "Sound Collection - New Original",
    title: "Love it! (New Original Version)",
    guest: "初音ミク",
    pairs: [["S.C.X", "Clean Tears"]],
    source: "https://scx-ct.net/sp/neworiginal/"
  },
  {
    album: "ninelie EP",
    title: "ninelie",
    principal: "Aimer",
    pairs: [["EGOIST", "chelly"]],
    source: "https://kabaneri.com/music/"
  },
  {
    album: "Forest",
    title: "Forest",
    principal: "Kirara Magic",
    pairs: [["Shion", "Shion Lee"]],
    source: "https://soundcloud.com/kiraramagic/forest-feat-shion"
  }
];

const titleKey = (name: string) => aliasKey(parseRecordingMetadata(name).baseTitle);
const byRelease = new Map(releases.map((c) => [`${compactAlbumText(c.album)}:${titleKey(c.title)}`, c]));
export function requestedCredit(track: NormalizedTrack): Credit | undefined {
  if (!track.albumName) return;
  const title = parseRecordingMetadata(track.originalName);
  const credit = byRelease.get(`${compactAlbumText(track.albumName)}:${aliasKey(title.baseTitle)}`);
  if (!credit || (credit.principal && aliasKey(credit.principal) !== aliasKey(track.artists[0] ?? ""))) return;
  if (compareVersionRelation(title, parseRecordingMetadata(credit.title)) !== "agree") return;
  const names = new Set([...track.artists, ...title.featuredArtists].map(aliasKey));
  const expected = credit.pairs.map(([name]) => aliasKey(name));
  if (credit.principal) expected.push(aliasKey(credit.principal));
  if (credit.guest) expected.push(aliasKey(credit.guest));
  if (names.size === expected.length && expected.every((name) => names.has(name))) return credit;
}

export function releaseCredit(track: NormalizedTrack, candidate: AppleCandidate): Credit | undefined {
  if (
    !track.albumName ||
    !candidate.albumName ||
    !track.durationMs ||
    !candidate.durationMs ||
    Math.abs(track.durationMs - candidate.durationMs) > 750
  )
    return;
  const requested = requestedCredit(track);
  if (!requested) return;
  const album = compactAlbumText(candidate.albumName);
  const credit =
    requested.localized && album === compactAlbumText(requested.localized.album)
      ? { ...requested, ...requested.localized }
      : requested;
  if (album !== compactAlbumText(credit.album)) return;
  if (credit.principal && aliasKey(credit.principal) !== aliasKey(candidate.artistName)) return;
  const title = parseRecordingMetadata(candidate.name);
  if (compareVersionRelation(parseRecordingMetadata(track.originalName), title) !== "agree") return;
  if (![credit.title, credit.catalogTitle].some((name) => name && titleKey(name) === aliasKey(title.baseTitle))) return;
  // A release-specific principal credit cannot support an additional singer.
  // A documented guest still goes through the normal guest identity check.
  if (!credit.principal && title.featuredArtists.length !== (credit.guest ? 1 : 0)) return;
  const names = credit.principal ? title.featuredArtists : candidate.artistName.split(/\s+&\s+/u);
  if (
    names.length !== credit.pairs.length ||
    !credit.pairs.every(([, name]) => names.some((n) => aliasKey(n) === aliasKey(name)))
  )
    return;
  return credit;
}
