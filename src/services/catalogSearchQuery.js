'use strict';

// Used by the partner shadow search and first-party Shopping Agent before any catalog search.
const { ISO_3166_1_ALPHA_2_CODES } = require('../findProductsMulti/iso3166Alpha2');
const { sharedProductLength } = require('./catalogSubject');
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

// First-party, hosted and federated searches retain their stricter checks.
function hasSensitiveCatalogText(text) {
  if (CATALOG_DOMAIN_RE.test(text) || hasSensitiveFields(text)) return true;
  if (/^(?:credit card holder(?: wallet)?|ship to shore (?:radio|toy)s?)$/iu.test(text)) return false;
  if (/\b(?:address|password|passcode|e-?mail|phone number|call me|my (?:full )?name|ship to|bearer|security code|(?:live|living) at)\b/i.test(text)) return true;
  if (/\b(?:credit card|otp|token|pin code|patient|date of birth|birth ?date|order[ _-]?number)\b/i.test(text)) return true;
  return /\b\d+[a-z]?\s+.{1,64}\s+(?:street|st|ave|avenue|road|rd|drive|dr|lane|ln|blvd|boulevard|way|court|ct|place|pl|terrace|ter|parkway|pkwy|circle|cir|square|sq)\b/i.test(text);
}

// Use one role vocabulary for machine keys, marked labels and category
// fields. A bare role inside an ordinary query is not a key (e.g. shipper boxes).
const CONTACT_ROLE = /(?:shipping|delivery|billing|mailing|customer|buyer|account|recipient|consignee|addressee|receiver|payer|purchaser|travell?er|passenger|user|sender|shipper|seller|applicant|guest|requester|orderer|collector)/.source;
const CONTACT_KEY = new RegExp(CONTACT_ROLE + 's?(?:contact|name|address)|(?:shipto|billto|authorizeduser|accountholder)(?:contact|name)', 'iu');
const MARKED_ROLE = new RegExp('(?:^|[\\W_])' + CONTACT_ROLE + '\\s*(?:[:=#\\u2012-\\u2015]|\\s-|\\sis\\b)', 'iu');
const ROLE_CATEGORY = new RegExp('^' + CONTACT_ROLE + '$', 'iu');

// Compound labels, including machine keys and numbered travelers. Check
// the label rather than trying to recognize a person's name in its value.
const CONTACT_PARTY = new RegExp('(?:' + CONTACT_ROLE + '|pickup|dropoff|driver|card|booking|ticket|reservation)' +
  '(?:person|owner|contact|name)', 'iu');
// Check the field side of an assignment, even for an unfamiliar phrase
// between a role and its value. Keep the full field boundary so a bare
// merchandise query such as "ticket holder" stays usable. A separator in
// the product text must not clear a subsequent field.
const PERSONAL_FIELD = new RegExp('\\b(?:' + CONTACT_ROLE +
  '|contact|name|person|owner|rider|pax|driver|book(?:ing|ed)|reserv(?:ation|ed)|ticket|boarding pass|(?:voucher|pass) holder|flight|pick ?up|drop ?off|order|invoice)\\b', 'iu');
function markedPersonalField(text) {
  if (!/[:=#\u2012-\u2015]|\s-/u.test(text)) return false;
  const fields = text.replace(/([a-z])([A-Z])/gu, '$1 $2').split(/([:=#\u2012-\u2015]|\s-)/u);
  for (let i = 1; i < fields.length; i += 2) {
    const words = fields[i - 1].replace(/[\p{P}\p{S}\s]+/gu, ' ').trim().split(' ');
    const label = words.slice(-8).join(' ');
    // Also guard a detached assignment with an unfamiliar label and
    // a plausible two-word value, including labels in other scripts.
    if ((fields[i] === ':' || fields[i] === '=') && /[,;|]/u.test(fields[i - 1]) &&
        detachedPair(fields[i + 1].trim().split(/[\s,;|]+/u).slice(0, 2))) return true;
    if (!PERSONAL_FIELD.test(label)) continue;
    // A dash or # can also mark a product option. Require another
    // personal cue before treating that separator as an assignment.
    if (fields[i] === ':' || fields[i] === '=' ||
        /\b(?:name|contact|owner|holder|person|details|info|under|to|for)\b/iu.test(label)) return true;
  }
  return false;
}

// A bare "ticket holder" or "boarding pass holder" can be merchandise.
// Look for an assigned role, a value in another clause or a named action,
// including descriptions where the person appears before the role.
const HOLDER = /(?:booking|reservation|ticket|boarding ?pass|order|voucher|pass|account) ?holders?/.source;
const ASSIGNED_HOLDER = new RegExp('\\b(?:' + HOLDER + ' (?:is|are|was|will be|named?|details|contact|of record)' +
  '|(?:is|as|was|will be) (?:the |our |my )?' + HOLDER + ')\\b', 'iu');
const HOLDER_FIELD = new RegExp('(?:\\b' + HOLDER + '\\s*[,;|/]|[,;|]\\s*' + HOLDER + '\\s+\\p{L})', 'iu');
const BOOKING_ITEM = /(?:(?:ticket|booking|reservation|flight|room|seat|order|parcel|package|shipment|voucher|account)s?|pass(?:es)?|delivery)/.source;
const ASSIGNED_ITEM = new RegExp('\\b' + BOOKING_ITEM + '(?: [^ ]+){0,3} ' +
  '(?:held by|made out to|issued to|assigned to|registered to|reserved for|booked for)\\b', 'iu');

// Unknown names in recipient positions need no dictionary or casing.
// These checks only withhold a query. They cannot override any independent
// identity, locator or contact veto, or change product matching.
const LATIN_WORD = /^[\p{Script=Latin}][\p{Script=Latin}\p{M}'’-]{0,39}$/u;
const HOLDER_ROLE = new RegExp('^' + HOLDER + '$', 'iu');
const FUNCTION_WORD = /^(?:the|this|that|an|for|with|without|in|on|of|by|to|and|or|all|any|every|your|their|his|her|my|me|our|us|ages?|size|pack|pair|set)$/iu;
const AUDIENCE = /^(?:kids|children|teens|women|men|adults|students|parents|babies|friend|dogs|cats)$/iu;
const BODY_AREA = /^(?:skin|hair|eyes?|lash(?:es)?|lips?|brows?|scalp|feet|hands?|thighs?|circles|lines|prone|ends|loss|undertones?)$/iu;
const USAGE = /^(?:dashboard|frame|box|use|wear|weather|pro|flights?|support|running|hiking|training|sports|night|walks|school|watch|gaming|calls|tag|born|bottles?|mugs?|shirts?|pads|earbuds)$/iu;
const ATTRIBUTE = /^(?:black|brown|white|red|blue|green|pink|silver|gold|cotton|wool|leather|high|low|small|medium|large|clear|new|light|dark|warm|cool|long|short|wide|thin|thick|non|running|hiking|thermal|crew|waterproof|wireless)$/iu;
function recipientPair(first, second) {
  if (!first || !second || !LATIN_WORD.test(first) || !LATIN_WORD.test(second)) return false;
  if (FUNCTION_WORD.test(first) || FUNCTION_WORD.test(second) || AUDIENCE.test(first) || AUDIENCE.test(second)) return false;
  if (/^walls?$/iu.test(second) && ATTRIBUTE.test(first)) return false;
  return !BODY_AREA.test(second) && !USAGE.test(second) && !/^(?:a|very|retinol|vitamin|fragrance|wireless|ceramic|walking|hiking)$/iu.test(first);
}

// Without a recipient preposition, require a separate clause, a change
// of script, or a personal item distinct from the possible name.
const WEARABLE = /^(?:socks?|shirts?|jackets?|coats?|gloves?|sneakers?|sandals?|boots?|hats?|hoodies?|shorts|pants|leggings|sweaters?)$/iu;
// Both words must form an option in this position. A color surname
// alone is not evidence against a recipient (e.g. a name ending in Brown).
const APPAREL_OPTION = /^(?:gr[ae]y|heather|sand|moss|navy|stripe|jet|rose|pro|max|petite|tall|extra|xx?|xs|xl|xxl)$/iu;
function apparelOption(word) { return ATTRIBUTE.test(word) || APPAREL_OPTION.test(word); }

function detachedPair(pair) {
  return pair.length === 2 && recipientPair(...pair) && !ATTRIBUTE.test(pair[0]) &&
    !/^(?:wallet|phone|gift|display|ticket|boarding|face|hand|body)$/iu.test(pair[0]);
}

// A plug's compatibility can be a two-word region. Require the entire
// product phrase and a region name from the local vocabulary. This only
// narrows the two recipient-pair checks and never selects the buyer market.
const regionPairs = new Set();
for (const style of ['long', 'short']) {
  const names = new Intl.DisplayNames('en', { type: 'region', style });
  for (const code of ISO_3166_1_ALPHA_2_CODES) {
    const name = names.of(code);
    if (/^[A-Za-z]+ [A-Za-z]+$/u.test(name)) regionPairs.add(name.toLowerCase());
  }
}
function plugDestination(text) {
  const match = /^(?:usb-c )?(?:travel |power )?(?:(?:plug |wall )?adapt[eo]rs?|plugs?) for ([a-z]+ [a-z]+)$/iu.exec(text.trim());
  return !!match && regionPairs.has(match[1].toLowerCase());
}

function unmarkedRecipient(text) {
  // A script change can delimit a name without an intervening space.
  const parts = text.replace(/(?<=\p{Script=Han})(?=\p{Script=Latin})|(?<=\p{Script=Latin})(?=\p{Script=Han})/gu, ' ')
    .replace(/[^\p{L}\p{N}\p{M}'’\-]+/gu, ' ').trim().split(' ').filter(word => /[\p{L}\p{N}]/u.test(word));
  if (/^[\p{Script=Latin}\p{M}]+ [\p{Script=Latin}\p{M}]+['’]s /iu.test(text) &&
      recipientPair(parts[0], parts[1])) return true;
  for (let i = 0; i + 2 < parts.length; i++) {
    if (/^for$/iu.test(parts[i]) && !/^(?:search(?:ing)?|look(?:ing)?|shop(?:ping)?)$/iu.test(parts[i - 1])) {
      // Two coordinated comparative adjectives in a longer benefit
      // phrase are modifiers, e.g. "for thicker, fuller looking lashes".
      if (i > 3 && i + 4 < parts.length && /er$/iu.test(parts[i + 1]) && /er$/iu.test(parts[i + 2]) &&
          /^looking$/iu.test(parts[i + 3]) && /s$/iu.test(parts[i + 4])) continue;
      if (recipientPair(parts[i + 1], parts[i + 2]) && !plugDestination(text)) return true;
    }
    if (i > 0 && HOLDER_ROLE.test(parts[i - 1] + ' ' + parts[i]) && detachedPair(parts.slice(i + 1, i + 3))) return true;
  }
  // A name can sit between a Han product and its size. Inspect the
  // intervening words independently of punctuation and whether the client
  // joined the digits to the name or left a space before the unit.
  const spans = text.split(/\p{Script=Han}+/u);
  for (let i = 1; i < spans.length - 1; i++) {
    // Trim boundary digits only. Internal digits belong to the token
    // (a single model code such as P-55C must not become two names).
    const words = spans[i].replace(/^[^\p{L}]+|[^\p{L}\p{M}]+$/gu, '')
      .split(/[^\p{L}\p{M}\p{N}'’-]+/u);
    if (detachedPair(words)) return true;
  }
  // Preserve punctuation as evidence before flattening query fields.
  const clauses = text.trim().split(/[,、;|()]+|:\s+|\s[-–—]\s/u).map(s => s.trim()).filter(Boolean);
  // A detached role can introduce a value without an assignment marker.
  if (clauses.slice(1).some(part => {
    const [role, value] = part.split(/\s+/u);
    return value && ROLE_CATEGORY.test(role) && LATIN_WORD.test(value);
  })) return true;
  // A personal pair beside a Han product description can be separated
  // from a quantity or option by an additional comma. Keep all boundaries.
  if (clauses.length > 1 && /\p{Script=Han}/u.test(text) &&
      clauses.some(part => detachedPair(part.split(/\s+/u)))) return true;
  if (clauses.length === 2 && parts.length <= 4 && clauses.some(s =>
      /^\p{Ll}/u.test(s) && detachedPair(s.split(/\s+/u)))) return true;
  // A two-word name can also follow an item and precede an option.
  for (let i = 0; i + 2 < parts.length; i++) {
    if (WEARABLE.test(parts[i]) && !(apparelOption(parts[i + 1]) && apparelOption(parts[i + 2])) &&
        detachedPair(parts.slice(i + 1, i + 3)) &&
        (i + 3 === parts.length || /^size$/iu.test(parts[i + 3]))) return true;
  }
  if (parts.length < 3 || parts.length > 4) return false;
  for (const start of [true, false]) {
    const pair = start ? parts.slice(0, 2) : parts.slice(-2);
    if (!detachedPair(pair)) continue;
    const item = start ? parts.slice(2) : parts.slice(0, -2);
    if (item.every(t => !/\p{Script=Latin}/u.test(t) && /[\p{Script=Han}\p{Script=Hangul}\p{Script=Katakana}\p{Script=Hiragana}]/u.test(t))) return true;
    if (parts.every(t => /^\p{Ll}+$/u.test(t))) {
      if (start && item.length === 1 && WEARABLE.test(item[0]) && !pair.every(apparelOption)) return true;
      if (item.length === 2 && (sharedProductLength(item, item) === 2 ||
          /^(?:face|eye) (?:wash|cream|lotion)$/u.test(item.join(' ')))) return true;
    }
  }
  return false;
}

function contactClause(text, words) {
  const clause = words.replace(/([a-z])([A-Z])/gu, '$1 $2');
  // A terminal material or a relative pickup deadline can describe an item.
  // Narrow only the corresponding role check, never skip screening the rest.
  const holderField = HOLDER_FIELD.test(text.replace(/[_-]/gu, ' ')) &&
    !/^(?:ticket|boarding pass|pass|voucher) holders?,\s*(?:leather|nylon|canvas|silicone|plastic)$/iu.test(text.trim());
  if (ASSIGNED_HOLDER.test(clause) || holderField ||
      ASSIGNED_ITEM.test(clause) || /\b(?:in|under) (?:the |my |our )?name\b|\b(?:on behalf of|in care of|belongs? to)\b/iu.test(clause)) return true;
  const handover = clause.replace(/\bpick ?up by (?:today|tonight|tomorrow)$/iu, '');
  // A handover or signature can identify a person even without a booking.
  return /\b(?:pick(?:ed|ing)? ?up|collect(?:ed|ing|ion)?|receiv(?:e|ed|ing)|sign(?:ed|ing)?(?: for)?|accept(?:ed|ing)?|deliver(?:ed|ing|y)?|hand(?:ed|ing)? over|drop(?:ped|ping)? off|claim(?:ed|ing)?|dispatch(?:ed|ing)?) by\b/iu.test(handover) ||
    /\b(?:will|can|shall|is to|authorized to) (?:pick ?up|collect|sign for|receive|accept delivery)\b/iu.test(clause);
}

// Match role + person labels, including split and full-width forms.
// A bare reservation or pickup word can describe the product itself.
function localizedContact(text, compact) {
  return /(?:[预預][订訂定约約]|[订訂购購][票座]|[领領]取|取[件货貨票]|提[货貨]|[签簽]收|代收|登[机機]|乘[车車机機]|入住)[人者]|(?:乘客|旅客|乘[员員]|入住客人)(?:姓?名|信息|[资資]料)/u.test(compact) ||
    /(?:乗客|搭乗客|宿泊客|利用客|ゲスト|お?客様)(?:の)?(?:お?名(?:前|義)?|氏名)/u.test(compact) ||
    /(?:予約|搭乗|乗車|宿泊|引き?取り?|受領|申し?込み?)[者人主]|(?:予約|航空券|チケット|搭乗券)(?:の)?名義/u.test(compact) ||
    /(?:예약|예매|탑승|승차|투숙|인수|픽업|신청|구매|결제)[인자]|(?:예약|예매|탑승객?|승객|투숙객|숙박객|게스트|항공권|픽업|수령|배송)(?:성명|이름|성함|명|고객명)/u.test(compact) ||
    /(?:乘客|旅客|乗客|搭乗客|宿泊客|ゲスト|お?客様|승객|탑승객|투숙객|숙박객|게스트)\s*[:=#]/u.test(text);
}

function bookingIdentity(text, words, compact) {
  return markedPersonalField(text) || CONTACT_PARTY.test(compact) ||
    /(?:pickupcollector|collection(?:is|was)?arrangedfor)/iu.test(compact) ||
    /(?:contact|name)(?:printed|shown|listed|registered|associated|linked)?(?:on|for|of|in|with)(?:the|my|our)?(?:airline|flight|train|hotel|travel)?(?:reservation|booking|ticket|boardingpass|transfer|ride|passenger|delivery|pickup|collection|order|invoice|receipt)/iu.test(compact) ||
    /(?:book(?:ing|ed)|reserv(?:ation|ed)|ticket(?:ed)?|order)(?:is|was)?(?:made|placed|created|held|registered)?(?:under|inthenameof)/iu.test(compact) ||
    /(?:ticket|booking|reservation|order|invoice)(?:is|was)?(?:issued|assigned|billed|registered)(?:to|for)/iu.test(compact) ||
    /(?:person|guest|customer)(?:whois|who|to)?(?:pick(?:ing)?up|collect(?:ing)?)/iu.test(compact) ||
    /(?:passenger|guest|travell?er|rider|pax)(?:details|information|info)/iu.test(compact) ||
    /\b(?:passenger|guest|travell?er|rider|pax) (?:number |no )?(?:\p{Nd}+|one|two|three|four|five|six|seven|eight|nine|ten)\b/iu.test(words);
}

// A six-letter uppercase word may be part of a title. Require a leading
// brand block or adjacent model, a multiword title and corroboration by
// other branding, a model or a measured quantity. This never permits a
// labeled locator, an alphanumeric PNR, or a code tacked onto a search.
function titleBrand(text, match) {
  const prefix = text.slice(0, match.index);
  const tail = text.slice(match.index + match[0].length);
  if (!/^(?:[A-Z]{2,} )*$/u.test(prefix) &&
      !/^[A-Z][A-Za-z]+ [A-Z]+\d+ $/u.test(prefix)) return false;
  if (!/^ (?:\d+[A-Z]+ )?\p{Lu}[\p{L}-]+ (?:& )?\p{Lu}[\p{L}-]+/u.test(tail)) return false;
  return prefix.length > 0 || /^ [A-Z]{2,} /u.test(tail) || /\b\d+(?:g|kg|ml|oz|gb|mah|mm|cm)\b/iu.test(tail);
}

// Names, booking references and flight identifiers survive the original
// address and number scrub. Withhold the whole request when unsure. This
// conservative local screen is not an identity classifier and must never
// generate an allowlist permission. A bare unmarked word may be ambiguous.
const GIVEN = /^(?:aaron|adam|alex(?:ander|andra)?|alice|alicia|amy|ana|andrew|anna|avery|ben(?:jamin)?|bob|brandon|brian|carlos|charlie|chlo[eé]|chris(?:topher)?|dan(?:iel)?|david|diana|emily|emma|ethan|eva|frank|george|hannah|henry|isabella|james|jane|jack|jacob|jason|jennifer|jessica|jim|john|jonathan|jose|juan|julia|karen|kevin|laura|lisa|linda|lucy|luis|maria|mary|michael|mike|nancy|olivia|paul|peter|priya|rachel|rebecca|richard|robert|sam(?:uel)?|sarah?|sophia|steve|susan|taylor|thomas|william|yvette|zachary)$/iu;
const FAMILY = /^(?:anderson|chen|davis|doe|dubois|evans|garcia|gupta|hernandez|jackson|johnson|jones|kim|kumar|lee|leroux|li|liu|lopez|martinez|miller|mori|nguyen|patel|rodriguez|sato|singh|smith|suzuki|tanaka|wang|wilson|williams|wong|yamamoto|zhang)$/iu;
const PROPER = /^\p{Lu}[\p{Ll}\p{M}]{1,30}(?:['’\-]\p{Lu}?[\p{Ll}\p{M}]+)?$/u;
const HAN_SURNAME = /[王李张張刘劉陈陳杨楊黄黃赵趙吴吳周徐孙孫马馬朱胡郭林何罗羅郑鄭梁谢謝宋唐许許韩韓冯馮邓鄧曹彭曾肖田董袁潘于余叶葉杜苏蘇魏吕呂丁沈江钟鍾蔡程方邹鄒熊金陆陸]/u;
const HAN_NAME = new RegExp(HAN_SURNAME.source + '\\p{Script=Han}{1,2}(?!\\p{Script=Han})', 'u');
function possibleIdentity(raw, localModel) {
  // Email components resemble names. The outer admission guard withholds
  // any redaction. Low-level legacy scrub callers receive only safe words.
  const text = scrubEmails(raw.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFC'), () => {});
  // A terminal product number in a named bag title is distinct from
  // an itinerary field. Preserve other travel, count and contact checks.
  if (/\b(?:luggage|bags?)\s*#/iu.test(text) &&
      !/^(?:\p{L}+[ -]){2,}bag #\d{2,5}$/iu.test(text)) return true;
  if (/\b(?:passengers?\s*[:=#]|(?:luggage|bags?)\s*[:=])|\b(?:\d+\s*(?:passengers?|pax)\b|JFK[_ ]?(?:T4|terminal[_ ]4)|GRAND_CENTRAL_TERMINAL|pickup[_ ]local[_ ]datetime)|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/iu.test(text)) return true;
  if (/(?:[+\uff0b]\s*\d|\(\d{2,4}\))(?:[\s,.·\-/()\u2010-\u2015]*\p{Nd}){6,}/u.test(text) &&
      !scrubQuery(text).redactions) return true;
  if (/(?:%40|%2b\d|%[a-f\d]{2}.*%[a-f\d]{2})/iu.test(text)) return true;
  if (/\b(?:pnr|passenger name record|flight(?:\s*(?:no|number|code|id))?\s*[:#=]?\s*\w*\d|(?:booking|reservation)\s*(?:ref(?:erence)?|number|code|locator|id)|record locator|airport transfer|pickup[_ ]?(?:time|local|date|at|from)|drop[_ -]?off|JFK\s*(?:T\s*4|terminal\s*4))\b|航班|订座号|預訂編號|予約番号|便名|항공편|예약번호/iu.test(text)) return true;
  // Flight designators can be all letters or contain a digit. Match compact
  // forms in either case. For spaced pairs avoid treating a size or unit
  // (e.g. XL 120) as a carrier. A bare short model is also ambiguous.
  if (/\b(?:aa|ac|ai|as|ba|b6|ca|cx|dl|ek|ey|jl|ke|lh|nh|oz|qf|qr|sq|ua|vs|wn|6e)[ -]?\d{1,4}[a-z]?\b/iu.test(text) ||
      /(?:^|[^a-zA-Z0-9-])(?:[A-Z]{2}|[A-Z][0-9]|[0-9][A-Z]) \d{3,4}(?![a-zA-Z0-9])/u.test(text.replace(/\b(?:XX?L|XX?S) (?=\d)/gu, ' '))) return true;
  for (const match of text.matchAll(/(?<![a-z0-9-])(?:[a-z]{2}|\d[a-z])-?\d{2,4}(?![a-z0-9])/giu)) {
    // Only the local catalog path can defer this single ambiguous token.
    // Carrier checks above, and all other identity checks, still veto it.
    if (localModel && match[0] === localModel) continue;
    // A dust/water rating must be followed by its specification.
    if (/^IP[0-6][0-9]$/iu.test(match[0]) &&
        /^ (?:water|dust)(?:proof|[ -]?resistant|[ -]?resistance)\b/iu.test(text.slice(match.index + match[0].length))) continue;
    // A short uppercase model embedded in a brand + model + product title
    // is different from a free-standing designator appended to a query.
    if (/^[A-Z]{2}\d{2}$/.test(match[0]) && /^\p{Lu}[\p{L}\p{M}]+ $/u.test(text.slice(0, match.index)) &&
        /^ (?:\p{Ll}+ ){1,4}\p{Ll}+$/u.test(text.slice(match.index + match[0].length))) continue;
    return true;
  }
  for (const match of text.matchAll(/(?<![a-zA-Z0-9])[a-zA-Z0-9]{6}(?![a-zA-Z0-9])/gu)) {
    const id = match[0];
    // Screen all positions including the middle of a phrase. Only an
    // independently supported brand has the title exception.
    // A known category noun standing as a product word (not a code
    // following a label) can also have six letters.
    if (/^[A-Z]{6}$/.test(id) && !titleBrand(text, match) && (text.trim() === id ||
        !/^(?:MAKEUP|SERUMS|BEAUTY|COTTON|SHIRTS|GLOVES|LOTION|CREAMS|TOWELS|SHIELD|FILTER)$/u.test(id))) return true;
    if (/[a-z]/i.test(id) && /\d/.test(id) && !/^\d+(?:ml|gb|mah|hz|mg|mm|cm|inch|pk|ct|pcs)$/i.test(id)) return true;
  }
  const tokens = text.match(/[\p{Script=Latin}\p{M}][\p{Script=Latin}\p{M}'’\-]*/gu) || [];
  // A single given-name token embedded inside an uninterrupted title
  // has weaker evidence than a name at a boundary, a pair in the name
  // vocabulary, or text separated from a title by punctuation.
  const titleCase = tokens.length >= 5 && tokens.every(token => PROPER.test(token)) &&
    text === tokens.join(' ') && !tokens.some(token => FAMILY.test(token)) &&
    tokens.filter(token => GIVEN.test(token)).length === 1;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i];
    if (titleCase && i > 0 && i + 3 < tokens.length) continue;
    if ((GIVEN.test(value) && (i > 0 || tokens.length <= 2 || FAMILY.test(tokens[i + 1]) || (PROPER.test(tokens[i + 1]) && !PROPER.test(tokens[i + 2])))) ||
        (FAMILY.test(value) && i > 0 && (i + 1 === tokens.length || PROPER.test(tokens[i-1])))) return true;
  }
  // A pair of proper names before/after lowercase search words is
  // ambiguous even if neither appears in a name vocabulary. Check the
  // original adjacent words so units, counts and labels remain distinct.
  const words = text.trim().split(/\s+/u);
  const lower = word => /^\p{Ll}{2,}$/u.test(word);
  // A short two-word catalog label may itself be title-cased. Keep
  // common category paths and option grammar out of the name heuristic.
  const label = word => /^(?:avenue|street|road|mugs?|body|hair|face|serums?|tint|oil|set|liner|cream|size|gold|shade)$/iu.test(word);
  // Initial plus surname (or the inverse) is unsafe even without a label.
  if (/(?:^|\s)(?:\p{Lu}\.\s*\p{Lu}\p{Ll}{2,}|\p{Lu}\p{Ll}{2,}\s+\p{Lu}\.)(?=\s|$)/u.test(text)) return true;
  // A regional adjective and a multiword lower-case description often
  // follow a brand. Explicit identity and known-name checks still apply.
  const descriptive = words.length >= 5 && /(?:ian|ean|ese)$/u.test(words[1]) &&
    words.slice(2).some(word => /(?:ed|ing)$/u.test(word));
  if ((!descriptive && words.length >= 4 && PROPER.test(words[0]) && PROPER.test(words[1]) &&
       !label(words[1]) && words.slice(2).every(lower)) ||
      (words.length >= 3 && PROPER.test(words.at(-2)) && PROPER.test(words.at(-1)) &&
       !label(words.at(-1)) && words.slice(0, -2).every(lower) && !plugDestination(text)) ||
      /[,;:]\s*\p{Lu}[\p{Ll}\p{M}'’\-]+\s+\p{Lu}[\p{Ll}\p{M}'’\-]+$/u.test(text)) return true;
  const compact = text.replace(/[\p{P}\p{S}\s]+/gu, '');
  // Check original boundaries too. Compaction joins a leading Han name
  // to a subsequent product noun, hiding its end boundary.
  // 李 in the intact compound 行李箱 (suitcase) is part of the noun.
  // Preserve the boundary: a name next to a count or another word
  // can otherwise disappear into a long Han run. Keep color and material
  // morphemes attached to the noun, and numeric comparators, out of this
  // check alone. Other privacy checks still see the original string.
  const hasHanName = text.includes('行李箱')
    ? HAN_SURNAME.test(text.replace(/(?:[黄黃金]色|[铝鋁]合金)?行李箱(?:\s*[黄黃金]色)?/gu, ' ')
        .replace(/[低高小大等]于(?=\s*\d)/gu, ' '))
    : HAN_NAME.test(text) || HAN_NAME.test(compact);
  return hasHanName ||
    /(?:^|[\s\p{P}])\p{Script=Han}{2,3}(?:子|郎|美|香|也|雄|夫|恵|介|奈|彦|之|枝)(?=$|[\s\p{P}])/u.test(text) ||
    /(?:山田|田中|佐藤|佐々木|鈴木|高橋|伊藤|渡辺|山本|中村|小林|加藤|吉田|山口|松本|井上|木村|林田|斎藤|清水|山崎|太郎|花子)/u.test(compact) ||
    /(?:^|[^가-힣])(?:김|박|최|정|조|윤|장|임|한|오|서|신|권|황|안|송|전|홍|문|배|강|남|이)[가-힣]{2}(?![가-힣])/u.test(text) ||
    /(?:김|박|최|정|홍)[가-힣]{2}$/u.test(compact);
}

// Identity labels are a veto for the whole supplier read. Inspect both the
// full input and the text that would be sent, independent of language or rank
// flags. Compacted forms are for detection only, never retrieval or logging.
function hasContactIdentity(raw, localModel) {
  if (typeof raw !== 'string') return true;
  const text = raw.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  const words = text.replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
  const compact = words.replace(/ /g, '').normalize('NFC');
  // Machine keys, shipping instructions and consignee fields can appear
  // before or after the value, including beyond the outbound length limit.
  // In a Han sentence the Latin brand and a single screened model can
  // look like a name after unmarkedRecipient trims the model's digits.
  // Check the residual separately. Every explicit label still sees both.
  const boundaryText = localModel
    ? text.replace(' ' + localModel + ' ', ' ')
    : text;
  if (unmarkedRecipient(boundaryText) || contactClause(text, words) || localizedContact(text, compact) || bookingIdentity(text, words, compact) ||
      CONTACT_KEY.test(compact) || /(?:full|first|last|given|family|contact|cardholder)name/iu.test(compact) ||
      /contact(?:info|details|person|number|phone|email)|nameon(?:the)?card/iu.test(compact)) return true;
  // Delivery notes are free text. Withhold the whole request without
  // attempting to infer a person's name or forwarding part of a note.
  if (/(?:delivery|shipping|courier|dropoff|pickup)(?:instructions?|notes?|remarks?|requests?|messages?)/iu.test(compact) ||
      /\b(?:leave|left) (?:it |this |the (?:parcel|package|order) )?with\b/iu.test(words) ||
      /\bhand(?:ed)? (?:it |this |over |the (?:parcel|package|order) )?to\b/iu.test(words)) return true;
  if (/\b(?:recipient|consignee|addressee|attn|care of|account ?holder|(?:my|is the) card ?holder)\b/iu.test(words) ||
      /\bc\s*\/\s*o\b/iu.test(text) ||
      (/\battention\b/iu.test(words) && !/^attention training (?:cards?|games?|books?)$/iu.test(words))) return true;
  // Transaction roles can be fields or sentences with intervening words.
  const directions = words.replace(/^ship to shore (?:radio|toy)s?$/iu, '');
  if (/\b(?:ship(?:ped|ping)?|deliver(?:ed|y)?|sell|sold|sent|send|mail(?:ed|ing)?|bill(?:ed|ing)?|invoiced?|addressed|payable|gift(?:ed)?|dispatch(?:ed)?)(?: [^ ]+){0,5} to\b/iu.test(directions) ||
      /\b(?:ship|bill|sold|deliver|mail|invoice)to\b/iu.test(words) ||
      /\b(?:ordered|purchased|bought|paid|requested|placed|booked|submitted|approved|collected|received|shipped|sent) ?by\b/iu.test(words) ||
      /\b(?:delivery|shipping|mailing|billing|purchased|ordered|booked) (?:to|for)\b/iu.test(words)) return true;
  // Keep punctuation for key-value separators, including quoted field names.
  const labels = text.replace(/\p{Quotation_Mark}/gu, '');
  if (MARKED_ROLE.test(labels) ||
      /(?:^|[\W_])(?:name|contact|attention|card[ _-]?holder|order for|authorized user)\s*(?:[:=#\u2012-\u2015]|\s-)/iu.test(labels) ||
      /\b(?:name|contact|customer|buyer|card ?holder) is\b/iu.test(words)) return true;
  // "cardholder" also names a product. Keep narrow merchandise contexts
  // for an unmarked field while still checking the rest of the input.
  for (const match of words.matchAll(/\bcard ?holder\b/giu)) {
    const tail = words.slice(match.index + match[0].length).trim();
    if (!tail || /^(?:wallets?|slim wallets?|rfid(?: blocking)?|black|brown|blue|red|leather)(?: for (?:men|women|kids))?$/iu.test(tail) ||
        /^for (?:men|women|kids)$/iu.test(tail) ||
        /^(?:with|without) (?:a )?(?:zip(?:per)?|coin pocket|rfid(?: blocking)?|strap)$/iu.test(tail)) continue;
    return true;
  }
  if (/(?:姓名|名字|名前|성함|이름)\s*[:=#]/u.test(labels)) return true;
  return /(?:[收寄发發送][件货貨]|下[单單]|[订訂][单單购購])[人者方]|(?:配送|送[货貨]|快[递遞])(?:[备備][注註]|要求|留言)|持卡人|[联聯][系係絡络繫](?:人|方式)|姓名|(?:寄|送|发|發)[给給]|寄[至往]/u.test(compact) ||
    /氏名|宛[名先]|[おオ]名前|受[けケ]?取[りリ]?[人者]|[おオ]?届[けケ]先|送[りリ]?主|差出人|(?:依頼|注文|購入|発送|送付)[主者人]|(?:配送|配達)(?:指示|備考|メモ)|配送先|送付先|請求先|住所|連絡先|カード(?:名義|所有者)/u.test(compact) ||
    /(?:수령|수취|수신|발송|발신|송하|주문)[인자]|(?:받는|받으시는|보내는|보내시는|주문하신|주문하는)(?:분|사람|이)|배송(?:요청|메모)|(?:고객|배송|카드|내|제)(?:이름|성함)|카드(?:명의|소유자)|연락처|배송지|주소/u.test(compact);
}

function hasSensitiveFields(text, localModel) {
  if (/パスワード|携帯番号|身[份分][证證]|[驗验][证證][码碼]|비밀번호|환자이름/.test(
    text.normalize('NFKC').replace(/[\p{P}\p{S}\s\p{Default_Ignorable_Code_Point}]/gu, ''))) return true;
  if (hasContactIdentity(text, localModel) || possibleIdentity(text, localModel)) return true;
  if (/\b(?:my phone|ship it to|(?:deliver|send|mail) (?:it )?to)\b/i.test(text)) return true;
  if (/\b(?:card number|account number|cvv2?|cvc2?|ssn|one[ -]time code|api[ _-]?key|client[ _-]?secret|access[ _-]?token)\b|\b(?:sk|pk)_(?:test|live)_/i.test(text)) return true;
  if (/\b(?:my pin|pin (?:is|number|\d+)|(?:verification|confirmation|login|authentication|auth|2fa) code|(?:shipping|billing) (?:info(?:rmation)?|details))\b/i.test(text)) return true;
  if (/\b(?:dob|born on|(?:tracking|customer)[ _-]?number|(?:order|tracking|customer)[ _-]?(?:id|no|ref(?:erence)?)|private input hidden)\b/i.test(text)) return true;
  return false;
}

// A street needs a plausible house number and a short name. A word like
// "drive" or "square" also needs an address ending, unlike "Main St".
const STREET = /\b\d{1,6}(?:-?[a-z])?,? ((?:(?:[\p{L}\p{M}.'’-]+|\d+(?:st|nd|rd|th)) ){1,3})(?:(?:jr|sr)\.? )?(?:street|st|avenue|ave|road|rd|lane|ln|boulevard|blvd|parkway|pkwy|terrace|ter|highway|hwy|(drive|dr|court|ct|place|pl|way|circle|cir|square|sq|crescent|cres|close|trail|trl|alley|aly|plaza|plz))\b/giu;
const ADDRESS_END = /^(?:$|[.,#]| (?:apt|apartment|unit|suite|[nsew]{1,2}|north|south|east|west|\d{5})\b)/i;
const CITY_ZIP = /^(?: [\p{L}.'’-]+,?){0,3} \d{5}\b/u;
const QUANTITY = /^(?:ml|(?:fl\.? )?oz|mg|kg|g|mm|cm|in|inch(?:es)?|ft|foot|feet|packs?|pieces?|pcs|gb|tb|terabytes?|gallons?|tiers?|steps?|count|ct|cups?|seats?|drawers?|players?|burners?|days?|months?|dollars?|persons?|thread)\b/i;

function hasPostalAddress(text) {
  if (/\b(?:p\.? ?o\.? box|post office box)\b/i.test(text)) return true;
  if (/\b(?:apt|apartment|suite|unit)\.? #?\d+[a-z]?(?:$|[.,#]| \d{5}\b)/i.test(text)) return true;
  if (/\b(?:street|st|avenue|ave|road|rd|lane|ln|boulevard|blvd|parkway|pkwy)[.,]? \d{5}\b/i.test(text)) return true;
  for (const match of text.matchAll(STREET)) {
    const [, name, ambiguous] = match;
    const prefix = text.slice(0, match.index);
    const rest = text.slice(match.index + match[0].length);
    if (CITY_ZIP.test(rest)) return true;
    if (/\d\.$|\b(?:sizes?|model|spf|(?:style|model|item|bond) (?:no\.?|number)) $/i.test(prefix)) continue;
    // "100 g cream" is a quantity. "123 G St" has a one-letter street name.
    if (QUANTITY.test(name) && name.length > 2) continue;
    if (/ st$/i.test(match[0]) && /^ (?:john|patrick|ive|tropez|augustine)(?:['’]?s)?\b/i.test(rest)) continue;
    if (/ road$/i.test(match[0]) && /^ (?:shoes?|bikes?|running|cycling)\b/i.test(rest)) continue;
    if (ambiguous) {
      if (!ADDRESS_END.test(rest) && !/^ \p{Lu}[\p{L}.'’-]+$/u.test(rest)) continue;
      if (/^drive$/i.test(ambiguous) && /\b(?:hard|flash|usb|thumb) $/i.test(name)) continue;
      if (/^trail$/i.test(ambiguous) && /\bgore[ -]tex $/i.test(name)) continue;
    }
    return true;
  }
  return false;
}

// A label like "credit card" can name a product. Check its immediate
// context, then keep scanning, including after a product such as a journal.
const FIELD = /(?:^|[\W_])(passwords?|passcode|address|phone number|call me|credit card|otp|token|pin code|patient|date of birth|birth ?date|order[ _-]?number|e-?mail|security code)(?=$|[\W_\d])/gi;
function hasPersonalField(text) {
  for (const match of text.matchAll(FIELD)) {
    const field = match[1].toLowerCase();
    const start = match.index + match[0].length - field.length;
    const next = text.slice(start + field.length);
    if (/\b(?:my|our|your|his|her|their|user|login|home|work|shipping|billing|delivery|mailing|is)[ _-]$/i.test(text.slice(0, start))) return true;
    if (/^ *(?:is\b|at\b|[:=#]|\+?\d)/i.test(next)) return true;
    // Unmarked words can be the password itself. Keep the exceptions narrow.
    if (field.startsWith('password') && !/^ (?:book|notebook|journal|keeper|organizer|log)s?(?: |$)/i.test(next)) return true;
    if (field === 'passcode' && !/^ (?:lock|keypad|door)s?(?: |$)/i.test(next)) return true;
    if (field === 'address' && !/^ (?:book|label|number|sign|stamp|plaque|sticker)s?(?: |$)/i.test(next)) return true;
  }
  return false;
}

function sensitiveShopifyText(text, localModel) {
  const check = text.replace(/(?![0-9])\p{Nd}/gu, '0');
  if (hasSensitiveFields(check, localModel) || hasPersonalField(check)) return true;
  if (/(?:^|[\W_])(?:my|user|login|home|work|shipping|billing|delivery|mailing)(?:pass[ _-]?(?:words?|code|phrase)|passwd|pwd|addr(?:ess)?)(?=$|[\W_\d])/i.test(check)) return true;
  if (/(?:^|[\W_])(?:pass[ _-](?:words?|code)|pass[ _-]?phrase|passwd|pwd|addr|passport number|contraseña|dirección)(?=$|[\W_\d])/i.test(check)) return true;
  if (/\bpass *[:=]|\b(?:ship|deliver|send|mail) this to\b|\bship to\b(?! shore\b)|\bbearer\b(?! bonds?\b)/i.test(check)) return true;
  if (/密码|密碼|地址|(?:路|街|巷)\s*\d+\s*[号號]/u.test(check)) return true;
  if (/\bmy (?:full )?name *(?:is\b|[:=]|\d)/i.test(check)) return true;
  if (/\b(?:i (?:am )?|i'm )(?:live|living) at\b|\b(?:live|living) at \d/i.test(check)) return true;
  return hasPostalAddress(check);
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

// A short hyphenated model can look exactly like a flight number. This
// helper never authorizes sending it anywhere. Allow a single local search
// for the *remaining* words, retaining the token only for in-memory checks.
// Do not admit free-standing, attached, itinerary or multiple identifiers.
const SHOPPING_FOR = /^(?:please )?(?:find|show|recommend|suggest)(?: me)? (?:a (?:seller|shop|store)|(?:purchase|buying) options) for /iu;
const SEARCH_COMMAND = /^(?:please )?(?:find|show|recommend|suggest)(?: me)? /iu;

function localModelQuery(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_QUERY_LENGTH ||
      /[\p{C}@＠]/u.test(raw)) return null;
  const original = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  // Only remove a complete request clause at the start. A recipient
  // following the product or any explicit field is still screened.
  const text = original.replace(SHOPPING_FOR.test(original) ? SHOPPING_FOR : SEARCH_COMMAND, '');
  if (original.length > MAX_QUERY_LENGTH || scrubQuery(original).redactions ||
      /\b(?:flights?|airlines?|airports?|pnr|passengers?|bookings?|pickup|itinerary|boarding|arrival|departure|terminal|transfer|reservation|ticket)\b|航班|机场|機場|接机|接機|旅客|空港|搭乗|航空|공항|항공|탑승|예약/iu.test(text)) return null;
  const codes = [...text.matchAll(/(?<= )[A-Z]{2}-[0-9]{2,4}(?= )/gu)];
  if (codes.length !== 1) return null;
  const [{ 0: code, index }] = codes;
  const prefix = text.slice(0, index).trimEnd();
  const suffix = text.slice(index + code.length).trimStart();
  // Require a brand-like token, a product phrase, and a separate specification.
  if (!/(?:\p{Lu}[\p{L}\p{M}]{2,}|[\p{Script=Han}\p{Script=Katakana}\p{Script=Hangul}ー]{2,})$/u.test(prefix) ||
      !/^(?:\p{L}[\p{L}\p{M}\d-]+|\p{Script=Hangul} (?=\p{Script=Hangul}))/u.test(suffix) ||
      !/(?:\d(?:[.,]\d+)?\s*[-–]?\s*(?:\p{L}|["″])|(?:\bEU |欧码|歐碼)\d{2}\b)/u.test(prefix + ' ' + suffix)) return null;
  const latin = text.match(/[\p{Script=Latin}\p{M}]+/gu) || [];
  if (latin.some(word => GIVEN.test(word) || FAMILY.test(word)) ||
      /(?:^|\s)\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+(?=\s|$)/u.test(text) ||
      /\b(?:JFK|LAX|SFO|SIN|HND|ICN|LHR|PNR|T\d+)\b|\d{1,2}:\d{2}|\d{2,4}[-/]\d{1,2}[-/]\d{1,4}/iu.test(text) ||
      /\b[A-Z]{3}[- ](?:to[- ])?[A-Z]{3}\b/u.test(text) ||
      sensitiveShopifyText(text, code)) return null;
  const residual = prefix + ' ' + suffix;
  const prepared = prepareShopifyQuery(residual);
  if (!prepared || prepared.redactions || prepared.text !== residual || hasSensitiveCatalogText(residual)) return null;
  return {
    query: residual,
    matches(row) {
      if (row?.source_table !== 'catalog_products' || !row.source_variant_id ||
          typeof row.title !== 'string' || typeof row.brand !== 'string') return false;
      const title = row.title.normalize('NFKC').trim().replace(/\s+/gu, ' ');
      const hits = [...title.matchAll(/(?:^| )([A-Z]{2}-[0-9]{2,4})(?= |$)/gu)];
      if (hits.length !== 1 || hits[0][1] !== code) return false;
      const brand = row.brand.normalize('NFKC').trim().toLowerCase();
      const leading = title.slice(0, hits[0].index).trim().toLowerCase();
      if (!brand || !leading) return false;
      // A localized brand may precede the model while the structured field
      // stores its Latin spelling. Never accept conflicting Latin brands.
      const localized = /^[\p{Script=Han}\p{Script=Katakana}\p{Script=Hangul}ー]+$/u.test(leading);
      if (brand !== leading && !(localized && /^[\p{Script=Latin} -]+$/u.test(brand))) return false;
      return [brand, leading].some(name => {
        if (!prefix.toLowerCase().endsWith(name)) return false;
        const prior = prefix.slice(0, -name.length);
        return !prior || /[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Hangul}]$/u.test(prior);
      });
    },
  };
}

// Hard PII, contact/booking/shipping roles, travel/itinerary markers, credentials,
// postal addresses, domains, phones, emails and explicit Latin person names.
// NEVER permitted even for in-memory reviewed-SKU catalog lookup.
const RETAIL_ATTRIBUTE_WORD = /^(?:green|gold|white|black|silver|blue|red|pink|brown|grey|gray|purple|orange|yellow|beige|clear|matte|glossy|polished|metallic|rose|forest|cool|warm|stainless|steel|aluminum|aluminium|plastic|glass|wood|wooden|cotton|wool|merino|linen|leather|silicone|ceramic|bamboo|nylon|canvas|rubber|wire|foam|cork|gel|oil|camellia|eucalyptus|lavender|caffeine|regular|unsweetened|scented|unscented|sensor|motion|pump|top|lid|lids|sided|soft|hard|mounted|window|full|size|type|usb|led|sd|hb|uk|us|input|text|roll|spray|modes|pairs|ports|pack|packs|coiled|fixed|weight|keyed|wedge|striped|solid|thermal|waterproof|wireless|bluetooth|mini|compact|portable|refill|refillable|leakproof|reusable|foldable|adjustable|hanging|insulated|heavy|duty|extra|large|small|medium|wide|narrow|slim|thick|thin|long|short|round|square|clear|opaque|natural|organic|classic|standard|pro|max|plus|ultra|lite|dual|single|double|triple|multi|set|kit|duo|trio|piece|pieces|count|oz|ml|mm|cm|kg|gb|tb|mah|hz|kw|w|v|l|g|m)$/iu;

function isRetailOptionClause(clause) {
  const tokens = clause.split(/\s+/u).filter(Boolean);
  if (tokens.length !== 2) return false;
  return tokens.some((tok) => {
    const cleanTok = tok.replace(/[^a-z0-9-]/giu, '');
    if (!cleanTok) return false;
    if (/\d/u.test(cleanTok)) return true;
    return cleanTok.split('-').some((part) => RETAIL_ATTRIBUTE_WORD.test(part));
  });
}

function hasHardPrivacySignal(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_QUERY_LENGTH) return true;
  if (/[\p{C}@＠]/u.test(raw)) return true;
  const normalized = raw.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFC');
  if (normalized.length > MAX_QUERY_LENGTH || scrubQuery(raw).redactions > 0) return true;
  if (/(?:%40|%2b\d|%[a-f\d]{2}.*%[a-f\d]{2})/iu.test(normalized)) return true;
  if (/(?:[+\uff0b]\s*\d|\(\d{2,4}\))(?:[\s,.·\-/()\u2010-\u2015]*\p{Nd}){6,}/u.test(normalized)) return true;
  if (CATALOG_DOMAIN_RE.test(normalized)) return true;
  const check = normalized.replace(/(?![0-9])\p{Nd}/gu, '0');
  if (hasPostalAddress(check) || hasPersonalField(check)) return true;
  const compact = check.replace(/[\p{P}\p{S}\s]+/gu, '');
  const words = check.replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
  if (/パスワード|携帯番号|身[份分][证證]|[驗验][证證][码碼]|비밀번호|환자이름/.test(compact)) return true;
  // Lock-type product modifiers (密码式 / 密碼式 / 密码锁 / 密碼鎖) are product specs, not secrets.
  if (/密码|密碼/.test(check.replace(/(?:密码|密碼)(?:式|锁|鎖)/gu, ''))) return true;
  if (/地址|(?:路|街|巷)\s*\d+\s*[号號]/u.test(check)) return true;
  if (/\b(?:my phone|ship it to|(?:deliver|send|mail) (?:it )?to|ship this to|ship to(?! shore\b)|bearer(?! bonds?\b)|pass *[:=]|my (?:full )?name *(?:is\b|[:=]|\d)|(?:i (?:am )?|i'm )?(?:live|living) at)\b/i.test(check)) return true;
  if (/\b(?:card number|account number|cvv2?|cvc2?|ssn|one[ -]time code|api[ _-]?key|client[ _-]?secret|access[ _-]?token)\b|\b(?:sk|pk)_(?:test|live)_/i.test(check)) return true;
  if (/\b(?:my pin|pin (?:is|number|\d+)|(?:verification|confirmation|login|authentication|auth|2fa) code|(?:shipping|billing) (?:info(?:rmation)?|details)|dob|born on|(?:tracking|customer)[ _-]?number|(?:order|tracking|customer)[ _-]?(?:id|no|ref(?:erence)?)|private input hidden)\b/i.test(check)) return true;
  if (/(?:^|[\W_])(?:my|user|login|home|work|shipping|billing|delivery|mailing)(?:pass[ _-]?(?:words?|code|phrase)|passwd|pwd|addr(?:ess)?)(?=$|[\W_\d])/i.test(check)) return true;
  if (/(?:^|[\W_])(?:pass[ _-](?:words?|code)|pass[ _-]?phrase|passwd|pwd|addr|passport number|contraseña|dirección)(?=$|[\W_\d])/i.test(check)) return true;
  if (contactClause(check, words) || localizedContact(check, compact) || bookingIdentity(check, words, compact) ||
      CONTACT_KEY.test(compact) || /(?:full|first|last|given|family|contact|cardholder)name/iu.test(compact) ||
      /contact(?:info|details|person|number|phone|email)|nameon(?:the)?card/iu.test(compact) ||
      /(?:delivery|shipping|courier|dropoff|pickup)(?:instructions?|notes?|remarks?|requests?|messages?)/iu.test(compact) ||
      /\b(?:leave|left) (?:it |this |the (?:parcel|package|order) )?with\b/iu.test(words) ||
      /\bhand(?:ed)? (?:it |this |over |the (?:parcel|package|order) )?to\b/iu.test(words) ||
      /\b(?:recipient|consignee|addressee|attn|care of|account ?holder|(?:my|is the) card ?holder)\b/iu.test(words) ||
      /\bc\s*\/\s*o\b/iu.test(check) ||
      (/\battention\b/iu.test(words) && !/^attention training (?:cards?|games?|books?)$/iu.test(words))) return true;
  const directions = words.replace(/^ship to shore (?:radio|toy)s?$/iu, '');
  if (/\b(?:ship(?:ped|ping)?|deliver(?:ed|y)?|sell|sold|sent|send|mail(?:ed|ing)?|bill(?:ed|ing)?|invoiced?|addressed|payable|gift(?:ed)?|dispatch(?:ed)?)(?: [^ ]+){0,5} to\b/iu.test(directions) ||
      /\b(?:ship|bill|sold|deliver|mail|invoice)to\b/iu.test(words) ||
      /\b(?:ordered|purchased|bought|paid|requested|placed|booked|submitted|approved|collected|received|shipped|sent) ?by\b/iu.test(words) ||
      /\b(?:delivery|shipping|mailing|billing|purchased|ordered|booked) (?:to|for)\b/iu.test(words)) return true;
  const labels = check.replace(/\p{Quotation_Mark}/gu, '');
  if (MARKED_ROLE.test(labels) ||
      /(?:^|[\W_])(?:name|contact|attention|card[ _-]?holder|order for|authorized user)\s*(?:[:=#\u2012-\u2015]|\s-)/iu.test(labels) ||
      /\b(?:name|contact|customer|buyer|card ?holder) is\b/iu.test(words) ||
      /(?:姓名|名字|名前|성함|이름)\s*[:=#]/u.test(labels)) return true;
  if (/(?:[收寄发發送][件货貨]|下[单單]|[订訂][单單购購])[人者方]|(?:配送|送[货貨]|快[递遞])(?:[备備][注註]|要求|留言)|持卡人|[联聯][系係絡络繫](?:人|方式)|姓名|(?:寄|送|发|發)[给給]|寄[至往]/u.test(compact) ||
      /氏名|宛[名先]|[おオ]名前|受[けケ]?取[りリ]?[人者]|[おオ]?届[けケ]先|送[りリ]?主|差出人|(?:依頼|注文|購入|発送|送付)[主者人]|(?:配送|配達)(?:指示|備考|メモ)|配送先|送付先|請求先|住所|連絡先|カード(?:名義|所有者)/u.test(compact) ||
      /(?:수령|수취|수신|발송|발신|송하|주문)[인자]|(?:받는|받으시는|보내는|보내시는|주문하신|주문하는)(?:분|사람|이)|배송(?:요청|메모)|(?:고객|배송|카드|내|제)(?:이름|성함)|카드(?:명의|소유자)|연락처|배송지|주소/u.test(compact)) return true;
  if (/\b(?:flights?|airlines?|airports?|pnr|passenger name record|passengers?|pax|bookings?|pickup|drop[_ -]?off|itinerary|boarding|arrival|departure|terminal|transfer|reservation|ticket|record locator)\b|航班|订座号|預訂編號|予約番号|便名|항공편|예약번호|机场|機場|接机|接機|旅客|空港|搭乗|航空|공항|항공|탑승|예약/iu.test(check)) return true;
  if (/\b(?:JFK|LAX|SFO|SIN|HND|ICN|LHR|T\d+)\b|\d{1,2}:\d{2}|\d{2,4}[-/]\d{1,2}[-/]\d{1,4}/iu.test(check)) return true;
  if (/\b[A-Z]{3}[- ](?:to[- ])?[A-Z]{3}\b/u.test(check)) return true;
  if (/\b(?:luggage|bags?)\s*[:=#]/iu.test(check) && !/^(?:\p{L}+[ -]){2,}bag #\d{2,5}$/iu.test(check)) return true;
  const latin = normalized.match(/[\p{Script=Latin}\p{M}]+/gu) || [];
  if (latin.some((word) => GIVEN.test(word) || FAMILY.test(word))) return true;
  if (/(?:^|\s)(?:\p{Lu}\.\s*\p{Lu}\p{Ll}{2,}|\p{Lu}\p{Ll}{2,}\s+\p{Lu}\.)(?=\s|$)/u.test(normalized)) return true;
  if (/(?:^|\s)\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+(?=\s|$)/u.test(normalized)) return true;
  for (const match of normalized.matchAll(/(?<![a-zA-Z0-9])[a-zA-Z0-9]{6}(?![a-zA-Z0-9])/gu)) {
    const tok = match[0];
    if (/^[A-Z]{6}$/.test(tok) && !titleBrand(normalized, match) && (normalized.trim() === tok ||
        !/^(?:MAKEUP|SERUMS|BEAUTY|COTTON|SHIRTS|GLOVES|LOTION|CREAMS|TOWELS|SHIELD|FILTER)$/u.test(tok))) return true;
    if (/[a-z]/i.test(tok) && /\d/.test(tok) && !/^\d+(?:ml|gb|mah|hz|mg|mm|cm|inch|pk|ct|pcs)$/i.test(tok)) return true;
  }
  return false;
}

// Local-only screening for East Asian shopping queries that tripped a soft
// external-egress heuristic (e.g. CJK surname/given-name overlap on product
// words like 森林绿/行李牌/玫瑰香/정리함/정사각/正方形, lock modifier 密碼式,
// or an embedded brand+model code). Never allows hard PII/travel signals, and
// only permits an opaque product_key SQL lookup after an exact in-memory match
// against the reviewed catalog index.
function localReviewedCatalogQuery(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_QUERY_LENGTH) return null;
  if (!/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(raw)) return null;
  if (hasHardPrivacySignal(raw)) return null;
  const normalized = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const codes = [...normalized.matchAll(/(?<![A-Za-z0-9-])[A-Z]{2}-[0-9]{2,4}(?![A-Za-z0-9])/gu)];
  if (codes.length > 1) return null;
  return {
    query: normalized,
    mode: 'reviewed_catalog',
    modelCode: codes.length === 1 ? codes[0][0] : null,
  };
}

// A complete discovery command has its own "for". In a measured product
// request this can look like a recipient. Keep every free-text word local.
// Only an established product head and measurement may become SQL binds.
// This exception never authorizes general supplier or shared-cache access.
function localCatalogQuery(raw) {
  const model = localModelQuery(raw);
  if (model || typeof raw !== 'string' || raw.length > MAX_QUERY_LENGTH ||
      /[\p{C}@＠]/u.test(raw) || !hasSensitiveCatalogText(raw)) return model;
  const original = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!SHOPPING_FOR.test(original) || original.length > MAX_QUERY_LENGTH || scrubQuery(original).redactions) return null;
  const query = original.replace(SHOPPING_FOR, '');
  if (hasHardPrivacySignal(query)) return null;
  const clean = prepareShopifyQuery(query);
  if (!clean || clean.redactions || clean.text !== query || hasSensitiveCatalogText(query)) return null;
  // Accept product + option clauses (commas, parens, or spaced dashes). Withhold
  // personal labels, person names, free-form delivery instructions and travel details.
  if (!/^[a-zA-Z][a-zA-Z0-9-]*(?: [a-zA-Z][a-zA-Z0-9-]*){0,8}(?:,| \(| [-–—] ).+$/u.test(query) ||
      /\b(?:from|by|name|contact|flights?|airlines?|airports?|passengers?|pickup|bookings?|travel[l]?er|itinerary|boarding|arrival|departure|terminal|transfer|reservation|ticket)\b/iu.test(query) ||
      /[:=#/;|+]/u.test(query)) return null;
  const latinWords = query.match(/[\p{Script=Latin}\p{M}]+/gu) || [];
  if (latinWords.some((word) => GIVEN.test(word) || FAMILY.test(word))) return null;
  for (let i = 0; i + 1 < latinWords.length; i += 1) {
    if (PROPER.test(latinWords[i]) && PROPER.test(latinWords[i + 1])) return null;
  }
  const clauses = query.split(/[,()]| [-–—] /u).map((c) => c.trim()).filter(Boolean);
  if (clauses.length < 2 || clauses.length > 4) return null;
  if (clauses.slice(1).some((c) => !isRetailOptionClause(c) && detachedPair(c.split(/\s+/u)))) return null;
  if (!clauses.slice(1).some((c) => /\d/u.test(c))) return null;
  return {
    query,
    requiresProductHead: true,
    matches: (row) => row?.source_table === 'catalog_products' && !!row.source_variant_id &&
      typeof row.title === 'string' && typeof row.brand === 'string' && !!row.brand.trim(),
  };
}

// Use the same final words for the foreground search and the shadow privacy
// check. A category may complete an address or a phrase in the query.
const CATEGORY_MAX_WORDS = 5;
const sameWord = word => word.toLowerCase().replace(/s$/u, '');

// Null means the category is unsupported. For a supported category, a null
// prepared query means the privacy check withheld the search.
function prepareCategoryQuery(query, category, prepare = prepareShopifyQuery) {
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
  // Apply the caller's full privacy policy before removing parent labels
  // and again after combining and deduplicating the outgoing words.
  // A whole category segment may be a field label, including a parent
  // discarded before supplier dispatch. Preserve separators like c/o too.
  const field = [...path, leaf].some(step => {
    const key = step.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{P}\p{S}\s]/gu, '');
    return ROLE_CATEGORY.test(key) || /^(?:contact|name|attention|attn|accountholder|authorizeduser)$/iu.test(key);
  });
  const withheld = field || !prepare(query) || (named.length && !prepare(named[0])) ||
    (original !== joined && !prepare(original));
  const prepared = withheld ? null : prepare(joined);
  return { query: joined, prepared };
}

module.exports = { localCatalogQuery, localModelQuery, localReviewedCatalogQuery, hasHardPrivacySignal, hasSensitiveCatalogText, MAX_QUERY_LENGTH, SCRUB_INPUT_MAX, scrubQuery, hasProductWords,
  prepareShopifyQuery, prepareCategoryQuery };
