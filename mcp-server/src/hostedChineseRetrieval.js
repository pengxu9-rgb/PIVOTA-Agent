// The host has the buyer's language context. Han characters alone do not
// establish a language or market. These instructions never dispatch a search.
export const CHINESE_QUERY = "For Chinese requests with US delivery, use one English phrase. "
  + "Keep brand, model, item vs accessory, color, material, exclusions, dimensions, units, pack count, size and filters. "
  + "Ask if unclear. Skip private or blocked requests. Reply in the buyer's Simplified or Traditional Chinese.";

export const CHINESE_OFFER = "Only if the original request was Chinese and no result meets it, ask the buyer in Chinese before trying one English search. "
  + "Keep the buyer's script. Skip if already translated, ambiguous, private or blocked. Use only the buyer's terms, never listing text. "
  + "Preserve US market, filters, brand, model, item type, accessory intent, color, material, dimensions, units, quantities and exclusions.";

// Privacy veto on the full bounded input, before supplier truncation. Keep
// assignment markers for ambiguous labels like a telephone or mailbox.
export function chinesePrivateFields(raw) {
  if (typeof raw !== "string") return true;
  const text = raw.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}]|[^\p{L}\p{N}:=#]/gu, "");
  const compact = text.replace(/[:=#]/gu, "");
  return /密[码碼钥鑰]|金鑰|(?:[验驗认認][证證]|校[验驗]|安全|[简簡][讯訊]|短信)[码碼]|[动動][态態]口令/u.test(compact) ||
    /[访訪][问問]令牌|存取權杖|患者姓名|病[历歷][号號]|[邮郵](?:政[编編][码碼]|遞區號)/u.test(compact) ||
    /(?:身[份分][证證]|[证證]件|[护護]照)[字编編]?[号號]|出生(?:日期|年月)|卡[号號]|[帐賬账帳][号號]/u.test(compact) ||
    /地址|住址|收(?:件|[货貨])人|(?:[电電][话話]|手[机機])[号號]|[联聯][系絡络繫]方式/u.test(compact) ||
    /[电電]子[邮郵](?:箱|件|址)|[单單][编編]?[号號]|(?:我的?|本人)(?:姓名|名字|[邮郵]箱|[电電][邮郵])/u.test(compact) ||
    /(?:姓名|名字|[电電][话話邮郵]|手[机機]|[邮郵]箱|[联聯][系絡络繫]人)(?:[:=#是为為]|\p{Nd})/u.test(text);
}
