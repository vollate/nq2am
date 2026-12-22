import type { AppleMatchReport } from "../types.js";

/**
 * Reviewed artist aliases used by the v2 matcher. New suggestions are never
 * added here automatically; this file is intentionally version controlled.
 */
export const REVIEWED_ARTIST_ALIASES: readonly (readonly string[])[] = [
  ["初音ミク", "Hatsune Miku", "Miku Hatsune"],
  ["鏡音リン", "Kagamine Rin", "Rin Kagamine"],
  ["鏡音レン", "Kagamine Len", "Len Kagamine"],
  ["巡音ルカ", "Megurine Luka", "Luka Megurine"],
  ["重音テト", "Kasane Teto", "Teto Kasane"],
  ["トゲナシトゲアリ", "TOGENASHI TOGEARI"],
  ["cosMo@暴走P", "cosMo@Bousou-P", "cosMo"],
  ["void", "void(Mournfinale)", "void (Mournfinale)"],
  ["モリモリあつし", "Morimori Atsushi"],
  ["平井堅", "Ken Hirai"],
  ["米津玄師", "Kenshi Yonezu"],
  ["小糸侑", "Yuu Koito"],
  ["七海燈子", "Touko Nanami"],
  ["目黒将司", "Shoji Meguro"],
  ["川村ゆみ", "Yumi Kawamura"],
  ["高橋洋子", "Yoko Takahashi", "Takahashi Yoko"],
  ["中島美嘉", "Mika Nakashima", "Nakashima Mika"],
  ["林原めぐみ", "Megumi Hayashibara", "Hayashibara Megumi"],
  ["雨宮天", "Sora Amamiya", "Amamiya Sora"],
  ["寿美菜子", "Minako Kotobuki", "Kotobuki Minako"],
  ["高田憂希", "Yuuki Takada", "Takada Yuuki", "Yuki Takada", "Takada Yuki", "Yūki Takada", "Takada Yūki"],
  ["ヨルシカ", "Yorushika"],
  ["ずっと真夜中でいいのに。", "ZUTOMAYO"],
  ["結束バンド", "Kessoku Band"],
  ["ピノキオピー", "PinocchioP"],
  ["ナユタン星人", "NayutalieN"],
  ["まふまふ", "Mafumafu"],
  ["ななひら", "Nanahira"],
  // Apple Music localized artist pages: https://music.apple.com/{jp,us}/artist/{id}
  ["ダズビー", "DAZBEE", "다즈비"], // 1250364643 (also /kr/)
  ["ラマーズP", "lamazeP"], // 642832884
  ["かめりあ", "Camellia"], // 566485174
  ["きくお", "Kikuo"], // 329020708
  ["いよわ", "Iyowa"], // 1494620389
  ["まらしぃ", "marasy"], // https://www.marasy8.com/ and Apple Music 408616517
  ["無力P", "Powerless", "MuryokuP"], // https://powerless.bandcamp.com/album/lost-desire
  ["三浦透子", "Toko Miura"], // https://www.tokomiura.com/
  ["天宮みや", "Miya Amamiya"], // Apple Music release 1773217612, ja/en
  ["くろくも", "KUROKUMO"], // https://www.tunecore.co.jp/artists/kurokumo
  ["花譜", "KAF"], // https://kaf.kamitsubaki.jp/
  ["森羅万象", "Shinrabansho"], // https://shinrabansho-music.com/about and Apple Music JP/TR credit JPW562107928
  ["+α/あるふぁきゅん。", "Alfakyun"], // https://www.jvcmusic.co.jp/-/Artist/A024919.html
  // Reviewed Japanese/English credits on the same Apple catalog entry (song IDs).
  ["可不", "KAFU"], // 1657094169, 1678054835 (not KAF)
  ["をとは", "Wotoha"], // 1635309371, 1684627058
  ["棗いつき", "Itsuki Natsume", "Natsume Itsuki"], // 1592941400, 1632709429
  ["光吉猛修", "Takenobu Mitsuyoshi"], // 1648492650
  ["春茶", "Harutya"], // 1448704871
  ["眞白桃々", "Momo Mashiro"], // 1460690821
  ["25時、ナイトコードで。", "Nightcord at 25:00"], // 1791692625, 1722581017
  ["ゆある", "Yuaru"], // https://www.ast-luna.com/music/ignition/
  ["ねんね", "Nenne"], // https://h-nenne.info/profile
  ["式部めぐり", "Shikibu Meguri"], // https://www.skmgsysy.com/
  ["ローラーガール", "Roller Girl"], // https://soundcloud.com/tkrism/jellyfish
  ["浅場佳苗", "Kanae Asaba"], // https://kanaeasaba.com/
  // Profile metadata links 柚木梨沙 to Risa Yuzuki; Apple song 1388852619
  // credits 柚木梨沙 in JP and Yuzuki Risa in TR. Do not reverse arbitrary names.
  ["柚木梨沙", "Risa Yuzuki", "Yuzuki Risa"] // https://www.yuzu-risa.com/profile
] as const;

export type ArtistAliasSuggestion = {
  sourceArtist: string;
  candidateArtist: string;
  confirmations: number;
};

function suggestionKey(sourceArtist: string, candidateArtist: string): string {
  return `${sourceArtist.trim()}\u0000${candidateArtist.trim()}`;
}

/**
 * Extract offline alias suggestions from explicit manual selections. The
 * result is diagnostic data only and is never consulted by runtime matching.
 */
export function extractArtistAliasSuggestions(reports: readonly AppleMatchReport[]): ArtistAliasSuggestion[] {
  const suggestions = new Map<string, ArtistAliasSuggestion>();
  for (const report of reports) {
    for (const result of report.results) {
      if (result.status !== "matched" || result.selectionSource !== "manual" || !result.selectedId) continue;
      const sourceArtist = result.track.artists[0]?.trim();
      const selected = result.candidates?.find((candidate) => candidate.id === result.selectedId);
      const candidateArtist = selected?.artistName.trim();
      if (!sourceArtist || !candidateArtist || sourceArtist === candidateArtist) continue;

      const key = suggestionKey(sourceArtist, candidateArtist);
      const existing = suggestions.get(key);
      if (existing) {
        existing.confirmations += 1;
      } else {
        suggestions.set(key, { sourceArtist, candidateArtist, confirmations: 1 });
      }
    }
  }
  return [...suggestions.values()].sort(
    (left, right) =>
      right.confirmations - left.confirmations ||
      left.sourceArtist.localeCompare(right.sourceArtist) ||
      left.candidateArtist.localeCompare(right.candidateArtist)
  );
}
