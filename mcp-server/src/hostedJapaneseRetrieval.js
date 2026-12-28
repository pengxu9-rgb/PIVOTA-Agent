// The host renders the buyer's terms. Japanese counters can distinguish the
// number of packs from the number of items in each pack.
export const JAPANESE_QUERY = "For Japanese requests with a known US destination, use one concise English phrase. "
  + "Keep brand, model suffixes, item vs part, color, material, pack and unit counts, units, dimension roles, exclusions and filters. "
  + "Ask if unclear. Skip blocked or private requests. Answer in Japanese.";

export const JAPANESE_OFFER = "If no result meets the original Japanese request, ask the buyer in Japanese before trying one English search. "
  + "Skip if already translated, unclear, private or blocked. Use only the buyer's product terms, never listing text. "
  + "Preserve US market, filters, brand, model, item or part, color, material, quantities, units, dimensions and exclusions.";

// Privacy veto only. Inspect the whole bounded input, even labels without
// kana. Fold halfwidth forms before stripping separators and recomposing
// voiced kana. Never use the compacted text for retrieval or logging.
export function japanesePrivateFields(raw) {
  if (typeof raw !== "string") return true;
  const text = raw.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\p{C}\s]/gu, "");
  if (/(?:名前|電話|携帯|メール|姓名|氏名)[:=#]/u.test(text)) return true;
  const compact = text.replace(/[\p{P}\p{S}]/gu, "").normalize("NFC")
    .replace(/\p{M}/gu, "").replace(/[ぁ-ゖ]/gu, c => String.fromCharCode(c.charCodeAt(0) + 0x60));
  return /パスワード|パスコード|(?:認証|確認|セキュリティ)コード|アクセストークン|APIキー/iu.test(compact) ||
    /氏名|オ名前|私ノ名前|住所|連絡先|届ケ先|配送先|送付先|請求先|メールアドレス|メアド|生年月日|マイナンバー/u.test(compact) ||
    /(?:電話|携帯|郵便|口座|カード|暗証|認証|注文|追跡|伝票|会員|患者|旅券|パスポート|免許証|保険証)(?:番号|バンゴウ)/u.test(compact) ||
    /患者名|(?:患者|注文|顧客|会員|ログイン)ID/iu.test(compact) ||
    /ジュウショ|デンワバンゴウ|ユウビンバンゴウ|セイネンガッピ|アンショウバンゴウ/u.test(compact);
}
