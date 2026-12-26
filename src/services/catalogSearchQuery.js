'use strict';

// Used by the partner shadow search and first-party Shopping Agent before any catalog search.
const MAX_QUERY_LENGTH = 200;

// THE SCRUB. What it does, in order, on a string of at most SCRUB_INPUT_MAX characters (so every step is bounded):
//   1. NFKC: full-width forms (＠, ４１５) become their plain forms.
//   2. Email addresses, written plainly or obfuscated: spaces around `@` ("jane @ example.com"), `(at)` / `[at]` /
//      `{at}` / `<at>` and `(dot)` / `[dot]`, and the word form "jane at example dot com" / "jane at example.com".
//      Any whitespace-free token that then holds `@` next to a letter or digit goes.
//   3. Phone numbers and long digit runs: digit groups (any script: \p{Nd}) joined by short separators (spaces, dots,
//      commas, underscores, dashes, slashes, parentheses, brackets, `+`) form a run; a run of 7 OR MORE digits goes.
//      Kept, as product words:
//        - a number with a unit glued to it (120hz, 128gb, 30ml, 4k): it never joins a run (on its own it still goes
//          when it has 7+ digits);
//        - a year range (2023-2024, 1999/2000).
//      Nothing else is excepted (owner decision: strict): "270 2024" is a 7-digit run and goes, like "555 2024".
//      A lone group of 3-4 digits is never removed unless it is part of a 7+ digit run.
//   This scrub alone cannot remove credentials or postal addresses. Shopify requests
//   also need the whole-query check below, before truncation or dispatch.
const SCRUB_INPUT_MAX = 500; // the gateway's own search-query limit (findProductsMulti/queryLengthLimit DEFAULT_MAX_CHARS)
const PRE_NORMALIZE_MAX = 2000;
const RUN_MIN_DIGITS = 7;
const RUN_SEPARATOR_RE = /^[\s().,_\/\-+\[\]\u2010-\u2015\u2212]{1,3}$/u;
const YEAR_RE = /^(?:19|20)\d\d$/;
const UNIT_AFTER_RE = /^(?:hz|khz|mhz|ghz|gb|tb|mb|kb|ml|cl|dl|l|oz|floz|fl|g|kg|mg|lb|lbs|mm|cm|m|km|in|inch|inches|ft|k|p|w|kw|v|mah|wh|mp|x|pcs|pc|pk|pack|ct|count|s|th|st|nd|rd|yr|yrs|gen|fps|%|")(?![\p{L}\p{N}])/iu;

/** At most `max` characters, never ending inside a token: a token the cut would split is dropped whole. */
function boundAtToken(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return /\s/u.test(s[max]) ? cut : cut.replace(/\S+$/u, '');
}

function scrubEmails(s, note) {
  let out = s.replace(/\s*@\s*/gu, '@');
  out = out.replace(/\s*[(\[{<]\s*at\s*[)\]}>]\s*/giu, '@');
  out = out.replace(/\s*[(\[{<]\s*dot\s*[)\]}>]\s*/giu, '.');
  // "jane at example dot com", "jane.doe at example.co.uk"
  out = out.replace(
    /[\p{L}\p{N}._%+-]+\s+at\s+[\p{L}\p{N}-]+(?:(?:\s*\.\s*|\s+dot\s+)[\p{L}\p{N}-]+)+/giu,
    () => { note(); return ' '; },
  );
  return out.split(/(\s+)/u).map((tok) => {
    if (/[\p{L}\p{N}]@|@[\p{L}\p{N}]/u.test(tok)) { note(); return ' '; }
    return tok;
  }).join('');
}

function scrubDigitRuns(s, note) {
  const groups = [];
  for (const m of s.matchAll(/\p{Nd}+/gu)) {
    const end = m.index + m[0].length;
    groups.push({ start: m.index, end, digits: m[0].length, text: m[0], unit: UNIT_AFTER_RE.test(s.slice(end, end + 8)) });
  }
  const runs = [];
  let run = null;
  for (const g of groups) {
    const between = run ? s.slice(run.groups[run.groups.length - 1].end, g.start) : '';
    const prev = run && run.groups[run.groups.length - 1];
    if (run && !prev.unit && !g.unit && RUN_SEPARATOR_RE.test(between)) {
      run.groups.push(g);
      run.seps.push(between);
    } else {
      if (run) runs.push(run);
      run = { groups: [g], seps: [] };
    }
  }
  if (run) runs.push(run);
  const cuts = [];
  for (const r of runs) {
    const digits = r.groups.reduce((n, g) => n + g.digits, 0);
    if (digits < RUN_MIN_DIGITS) continue;
    const texts = r.groups.map((g) => g.text);
    const yearRange = texts.length === 2 && texts.every((t) => YEAR_RE.test(t)) && /^\s*[-\/\u2010-\u2015]\s*$/u.test(r.seps[0]);
    if (yearRange) continue;
    let start = r.groups[0].start;
    // A leading `+` or `(` belongs to the number.
    while (start > 0 && /[+(\[]/u.test(s[start - 1])) start -= 1;
    cuts.push([start, r.groups[r.groups.length - 1].end]);
  }
  if (!cuts.length) return s;
  let out = '';
  let at = 0;
  for (const [a, b] of cuts) { out += `${s.slice(at, a)} `; at = b; note(); }
  return out + s.slice(at);
}

/**
 * The query, scrubbed (see THE SCRUB above), whitespace collapsed, THEN capped at MAX_QUERY_LENGTH.
 * Returns { text, redactions }.
 */
function scrubQuery(raw) {
  let redactions = 0;
  const note = () => { redactions += 1; };
  let s = typeof raw === 'string' ? raw : String(raw == null ? '' : raw);
  s = boundAtToken(s, PRE_NORMALIZE_MAX).normalize('NFKC');
  s = boundAtToken(s, SCRUB_INPUT_MAX);
  s = scrubEmails(s, note);
  s = scrubDigitRuns(s, note);
  s = s.replace(/\s+/gu, ' ').trim();
  return { text: s.slice(0, MAX_QUERY_LENGTH).trim(), redactions };
}

/** At least two letters or digits: anything less is not a product query. */
function hasProductWords(text) {
  return (String(text).match(/[\p{L}\p{N}]/gu) || []).length >= 2;
}

const CATALOG_DOMAIN_RE = /\b(?:www\.|\S+\.(?:com|org|net|io|shop|co|cc|ai|app)\b)/iu;

// Shared by first-party and federated catalog searches before provider egress.
function hasSensitiveCatalogText(text) {
  return CATALOG_DOMAIN_RE.test(text) || hasSensitiveFields(text);
}

function hasSensitiveFields(text) {
  if (/\b(?:address|password|passcode|e-?mail|phone number|my phone|call me|my (?:full )?name|(?:ship|deliver|send|mail) (?:it )?to)\b/i.test(text)) return true;
  if (/\b(?:credit card|card number|account number|cvv2?|cvc2?|ssn|otp|one[ -]time code|bearer|api[ _-]?key|client[ _-]?secret|access[ _-]?token|token)\b|\b(?:sk|pk)_(?:test|live)_/i.test(text)) return true;
  if (/\b(?:my pin|pin (?:is|code|number|\d+)|(?:verification|confirmation|security|login|authentication|auth|2fa) code|(?:shipping|billing) (?:info(?:rmation)?|details)|(?:live|living) at)\b/i.test(text)) return true;
  if (/\b(?:patient|date of birth|birth ?date|dob|born on|(?:order|tracking|customer)[ _-]?(?:id|number|no|ref(?:erence)?)|private input hidden)\b/i.test(text)) return true;
  if (/\b\d+[a-z]?\s+.{1,64}\s+(?:street|st|ave|avenue|road|rd|drive|dr|lane|ln|blvd|boulevard|way|court|ct|place|pl|terrace|ter|parkway|pkwy|circle|cir|square|sq)\b/i.test(text)) return true;
  return false;
}

// Check a copy only. Product nouns at the start and measured quantities
// ("30 ml serum Dr Jart") do not exempt a later label or house number.
function sensitiveShopifyText(text) {
  const check = text
    .replace(/^(?:address (?=books?\b)|password (?=notebooks?\b)|token (?=rings?\b))/i, '')
    .replace(/(?![0-9])\p{Nd}/gu, '0')
    .replace(/\b(\d+)-([a-z])\b/gi, '$1$2')
    .replace(/\b(\d+[a-z]?), /gi, '$1 ')
    .replace(/\b(\d+) (?=(?:ml|(?:fl\.? )?oz|mg|kg|g|mm|cm|in|inch(?:es)?|packs?|pieces?|pcs|gb|tb)\b(?! (?:st|street|rd|road|ave|avenue)\b))/gi, '$1-');
  if (hasSensitiveFields(check)) return true;
  if (/(?:^|[\W_])(?:my|user|login|home|work|shipping|billing|delivery|mailing)?(?:pass[ _-]?(?:words?|code|phrase)|passwd|pwd|addr(?:ess)?|passport number|contraseña|dirección)(?=$|[\W_\d])/i.test(check)) return true;
  if (/\bpass *[:=]|\b(?:ship|deliver|send|mail) this to\b/i.test(check)) return true;
  if (/密码|密碼|地址|(?:路|街|巷)\s*\d+\s*[号號]/u.test(check)) return true;
  if (/\b(?:p\.? ?o\.? box|post office box|(?:apt|apartment|suite|unit)\.? #?\d+[a-z]?)\b/i.test(check)) return true;
  // Also recognize street names at the end or followed by a house number.
  // "road bike" and "street style" are not evidence of an address.
  if (/\p{L} (?:street|st|avenue|road|lane|boulevard|parkway|rd|ave|ln|blvd|pkwy)(?=$|[.,#]| \d)/iu.test(check)) return true;
  return /\b\d+[a-z]? .{1,64} (?:highway|hwy|trail|trl|alley|aly|crescent|cres|close|plaza|plz)\b/i.test(check);
}

// A label identifying a secret can follow the value, even beyond the 200
// characters sent. Refuse oversized input instead of checking only a prefix.
// A null result means no provider request, including background searches.
function prepareShopifyQuery(raw) {
  if (typeof raw !== 'string' || raw.length > SCRUB_INPUT_MAX) return null;
  const full = raw.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\s+/gu, ' ').trim();
  if (full.length > SCRUB_INPUT_MAX || /\p{C}/u.test(full) || sensitiveShopifyText(full)) return null;
  const prepared = scrubQuery(full);
  // Check domains before the cut, too. An email removed by the direct
  // search scrubber need not suppress the remaining product words.
  if (CATALOG_DOMAIN_RE.test(prepared.text) || (full.length > MAX_QUERY_LENGTH &&
      CATALOG_DOMAIN_RE.test(scrubEmails(full, () => {})))) return null;
  return sensitiveShopifyText(prepared.text) ? null : prepared;
}

// Use the same final words for the foreground search and the shadow privacy
// check. A category may complete an address or a phrase in the query.
const CATEGORY_MAX_WORDS = 5;
const sameWord = word => word.toLowerCase().replace(/s$/u, '');

// Null means the category is unsupported. For a supported category, a null
// prepared query means the privacy check withheld the search.
function prepareCategoryQuery(query, category) {
  if (query.length > SCRUB_INPUT_MAX) return null;
  const named = [category].flat().filter(v => v != null && v !== '');
  if (named.length > 1 || named.some(v => typeof v !== 'string' || v.length > SCRUB_INPUT_MAX || /\p{Nd}|:/u.test(v))) return null;
  const path = (named[0] || '').split(/[>/|]/u).filter(step => step.trim());
  const leaf = path.pop() || '';
  const words = leaf.split(/[\s_&,]+/u).filter(Boolean);
  if (words.length > CATEGORY_MAX_WORDS) return null;
  const has = new Set(query.split(/[\s,]+/u).map(sameWord));
  const joined = [query, ...words.filter(word => !has.has(sameWord(word)))].join(' ').trim();
  // A label in a discarded parent ("password > value") still matters.
  const original = [query, ...path, leaf].join(' ').trim();
  const prepared = original !== joined && !prepareShopifyQuery(original) ? null : prepareShopifyQuery(joined);
  return { query: joined, prepared };
}

module.exports = { hasSensitiveCatalogText, MAX_QUERY_LENGTH, SCRUB_INPUT_MAX, scrubQuery, hasProductWords,
  prepareShopifyQuery, prepareCategoryQuery };
