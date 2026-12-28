// The caller decides whether ranking is allowed and checks seller evidence.
// A title can justify closer inspection. It cannot select a variant.
function folded(value) {
  if (typeof value !== "string" || value.length > 200 || /\p{C}/u.test(value)) return "";
  // Restrict width folding to ASCII. NFKC alone also turns "m²" into "m2".
  return value.normalize("NFC").replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .toLowerCase().trim().replace(/\s+/gu, " ");
}

// Keep numbers, separators in codes and the order and multiplicity of words.
// Only fold punctuation between words when there is no numeric ambiguity.
function phrase(text) {
  if (!/\p{N}/u.test(text)) text = text.replace(/(?<=\p{L})(?:[,、:]\s*| [–—|-] )(?=\p{L})/gu, " ");
  if (!/^[\p{L}\p{M}\p{N} .-]+$/u.test(text) || /(?<!\d)\.|\.(?!\d)|(^| )-|-( |$)/u.test(text)) return "";
  return text;
}

function namesRequest(asked, row) {
  const title = folded(row?.title);
  if (!title) return false;
  if (phrase(title) === asked) return true;
  // A bare leading modifier can change the product even when the supplier
  // repeats it in the brand field. Require an explicit mark on the brand.
  const brand = folded(row?.brand);
  if (!/^\p{L}[\p{L}\p{M}]{1,31}$/u.test(brand) || /\p{N}/u.test(asked)) return false;
  if (!title.startsWith(brand)) return false;
  const rest = title.slice(brand.length);
  const separator = /^[®™](?: [–—|-] |: ?| )?/.exec(rest);
  return !!separator && phrase(rest.slice(separator[0].length)) === asked;
}

// Return a later, one-based position on this page, or zero to abstain.
// Use only after the exact-name comparison abstains. Pass an explicit
// predicate to gate intact, buyable rows. Keep supplier order among ties.
export function titleCandidate(query, rows, eligible) {
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 10 || typeof eligible !== "function") return 0;
  const asked = phrase(folded(query));
  const words = asked.match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  const cjk = /[\p{sc=Han}\p{sc=Hangul}\p{sc=Katakana}\p{sc=Hiragana}]/u;
  if (!/\p{L}/u.test(asked) || (words.length < 2 && !(cjk.test(asked) && [...asked].length >= 4))) return 0;
  const first = folded(rows[0]?.title);
  if (!first || !/\p{L}/u.test(first)) return 0;
  // Be more forgiving of the existing lead. Reordering, different spaces
  // and extra punctuation alone do not establish a coverage gap.
  const lead = first.replace(/[^\p{L}\p{M}\p{N}]/gu, "");
  // Check full numeric runs separately. Flattening the lead would count
  // 12m as coverage for 2m and X20 as coverage for X2.
  const numbers = text => text.match(/\p{N}+(?:[.,/]\p{N}+)*/gu) || [];
  const present = new Set(numbers(first));
  if (numbers(asked).every(n => present.has(n)) &&
      words.every(w => cjk.test(w) ? [...w].every(c => lead.includes(c)) : lead.includes(w))) return 0;
  for (let i = 1; i < rows.length; i++) {
    if (namesRequest(asked, rows[i]) && eligible(rows[i], i) === true) return i + 1;
  }
  return 0;
}
