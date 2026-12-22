'use strict';

const retinoidFamily = require('./retinoidFamily');

// Did the buyer say no to retinoids?
//
// "retinol free serum", "no retinol", "don't want retinol", "retinol broke me out", 레티놀 프리, or an
// ingredient the caller lists to avoid. The beauty search (inferBeautyMainlineIntent in src/server.js) and
// the last filter of an answer (applyRetinoidSafetyNetForInvokeResponse) then leave retinoids out, because
// that is what was asked for.
//
// Nothing here guesses at a buyer's health. Pregnancy, breastfeeding, fertility, children, prescriptions,
// skin conditions and sensitivity are not read, and none of them removes a product (removed 2026-12-22).
//
// The answer is read from the query text AND from the rest of the request: earlier turns, a profile's or a
// constraint's avoid list, a flag. It never decides what a product is.
//
// MATCHING. Words are matched on two views of the text:
//   - script view: NFKC, zero-width characters removed, lowercased. It keeps Hangul, Cyrillic, Thai and
//     CJK, which the search normaliser deletes.
//   - latin view: the script view with Cyrillic / Greek look-alikes mapped to Latin, accents removed, and
//     every non-letter turned into a space.

const RETINOID_REFUSED = 'retinoid_negation';

// ---------------------------------------------------------------------------------------------
// Retinoid names: used by the negation class and by ingredient constraints. Latin view / script view.
// Built from the shared family list (src/services/retinoidFamily.js): its names plus the wider stems the
// request side reads. A family name of several words is read whole where what follows it decides
// ("retinyl palmitate free" is a negation of the ester).
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A request naming a prescription brand means the retinoid, so the brands are names here.
// Two more prescription retinoid brands (a tazarotene lotion, a tretinoin cream) and the Thai for
// "retinal" are read on the request side only: as a product word either can mean something else.
const RETINOID_SIGNAL_EXTRA_LATIN = ['arazlo', 'renova'];
const RETINOID_SIGNAL_EXTRA_SCRIPT = ['เรตินัล'];
const RETINOID_FAMILY_LATIN_SOURCES = [
  ...retinoidFamily.RETINOID_FAMILY_LATIN, ...retinoidFamily.RETINOID_PRESCRIPTION_BRANDS, ...retinoidFamily.RETINOID_OTC_BRANDS,
  ...RETINOID_SIGNAL_EXTRA_LATIN,
]
  .map((name) => name.split(' ').map(escapeRegex).join('\\s'));
const RETINOID_FAMILY_SCRIPT_SOURCES = [...retinoidFamily.RETINOID_FAMILY_SCRIPT, ...RETINOID_SIGNAL_EXTRA_SCRIPT].map(escapeRegex);
const RETINOID_NAME_LATIN = new RegExp(
  `\\b(?:${[...RETINOID_FAMILY_LATIN_SOURCES, ...retinoidFamily.RETINOID_SAFETY_LATIN_STEMS].join('|')})\\b`,
);
const RETINOID_NAME_SCRIPT = new RegExp(
  [...RETINOID_FAMILY_SCRIPT_SOURCES, ...retinoidFamily.RETINOID_SAFETY_SCRIPT_STEMS.map(escapeRegex), ...retinoidFamily.RETINOID_FAMILY_RUSSIAN].join('|'),
);

// ---------------------------------------------------------------------------------------------
// The user saying no to retinoids. A negation counts only when it binds to the retinoid term itself:
// "no retinol", "retinol-free", "can't use retinol", "retinol irritates me". A negation of another
// word in the same text is not a "no" to the retinoid: "retinol without irritation", "oil free
// retinol", "non-comedogenic retinol", "retinol not greasy", "strongest retinol no prescription",
// "retinol free shipping", "retinol stopped working" all still ask for one.
// Matched on the latin view, where apostrophes are dropped and punctuation is a space
// ("retinol-free" is "retinol free", "don't" is "dont").
const RETINOID_NAME_FOR_NEGATION = `(?:${[
  ...RETINOID_FAMILY_LATIN_SOURCES,
  'retinol\\w*', 'retinal\\w*', 'retinoid\\w*', 'retinyl\\w*', 'retinoic', 'retinoate', 'tretinoin', 'isotretinoin', 'adapalene',
  'tazarotene', 'trifarotene', 'retin\\s?a', 'vit(?:amin)?\\s+a', 'granactive', 'hydroxypinacolone', 'hpr', 'differin', 'accutane',
].join('|')})`;
// Up to three filler words between the negation and the name: "no added retinol", "avoid any
// retinoids", "nothing with retinol", "avoid using any more retinol". Four are not a negation of the
// name: "what not to use with my retinol" asks how to pair it.
const NEGATION_FILLER = '(?:\\s+(?:any|a|an|the|added|more|my|with|to|use|using|products?\\s+with|anything\\s+with)){0,3}';
const NEGATION_BEFORE_NAME_LATIN = [
  'no', 'non', 'not', 'without', 'w\\s?o', 'zero', '0\\s?%', 'avoid\\w*', 'skip\\w*', 'minus', 'excluding', 'except', 'sans', 'sem', 'senza',
  'sin', 'ohne', 'free\\s+(?:of|from)', 'anything\\s+but', 'other\\s+than', 'instead\\s+of', 'nothing', 'never', 'nope', 'no\\s+thanks',
  'stop(?:ped)?(?:\\s+using)?', 'quit(?:ting)?', 'no\\s+more', 'dont\\s+want', 'do\\s+not\\s+want', 'dont\\s+use',
  'do\\s+not\\s+use', 'cant\\s+use', 'cannot\\s+use', 'can\\s+not\\s+use', 'cant\\s+tolerate', 'cannot\\s+tolerate',
  'cant\\s+handle', 'never\\s+use', 'wont\\s+use', 'hate[sd]?', 'allergic\\s+to', 'allergy\\s+to', 'intolerant\\s+(?:to|of)',
  'sensitive\\s+to', 'react(?:s|ed)?(?:\\s+badly)?\\s+to', 'reaction\\s+to', 'ditch(?:ing|ed)?',
];
const NEGATION_AFTER_NAME_LATIN = [
  'free(?!\\s+(?:shipping|delivery|gift|gifts|sample|samples|trial|returns?|standard|radicals?|size))',
  'alternatives?', 'substitutes?', 'replacements?', 'irritates?\\s+me', 'irritated\\s+me', 'burns?(?:\\s+my\\s+skin|\\s+me)?',
  'burned\\s+(?:my\\s+skin|me)', 'broke\\s+me\\s+out', 'breaks?\\s+me\\s+out', 'gives?\\s+me\\s+(?:a\\s+)?rash',
  'gave\\s+me\\s+(?:a\\s+)?rash', '(?:(?:is|are|was)\\s+)?not\\s+for\\s+me', '(?:is|are)nt\\s+for\\s+me', 'no\\s+thanks', 'nope', 'allergy', 'allergic',
  'intolerance', 'makes\\s+me\\s+(?:break\\s+out|peel|red)',
];
// A product word may sit between the name and what follows it: "retinol cream gives me a rash",
// "retinol serum, not for me".
const RETINOID_PRODUCT_WORD = '(?:\\s+(?:serums?|creams?|products?|oils?|lotions?|gels?|treatments?|moisturi[sz]ers?))?';
// Same, in other scripts. These count only NEXT TO a retinoid name, the way the strict ingredient
// reader (src/findProductsMulti/strictIngredientQuery.js, CJK_NEGATION_BEFORE_RE / _AFTER_RE) reads
// them, never as a substring anywhere in the text:
//   - 프리 is "free" in 레티놀프리 / 레티놀 프리 / 레티놀프리크림, but the start of 프리미엄 ("premium");
//   - 无 is "without" in 无视黄醇, but part of 无暇 ("flawless");
//   - без is "without" in без ретинола, but the start of безопасный ("safe");
//   - なし is "none" in レチノールなし, but part of はなし ("talk").
const NEGATION_BEFORE_NAME_SCRIPT = [
  '不含', '无添加', '無添加', '无', '無', '没有', '沒有', '避开', '避開', '避免', '不要', '不加', '不用', '不想用', '不想要',
  '不能用', 'ไม่มี', 'ปราศจาก', 'ไม่ใช้', 'ไม่เอา',
];
const NEGATION_AFTER_NAME_SCRIPT = [
  'フリー', '不使用', '無添加', 'なし', '無し', 'が使えない', 'は使えない', '使えない', '없는', '없이', '무첨가',
  '프리(?!미엄)', '대체', '代替', '替代', '平替', '过敏', '過敏', '안 ?쓰', '못 ?쓰',
];
const RETINOID_NAME_NEXT_TO_NEGATION = `(?:${[
  ...RETINOID_FAMILY_SCRIPT_SOURCES,
  '视黄醇', '視黃醇', '维a醇', '維a醇', 'a醇', '维甲酸', '維甲酸', 'レチノール', '레티놀', '레티날', '레티노이드', '레티닐 ?팔미테이트',
  'retinol', 'retinal', 'retinoids?', 'tretinoin', 'adapalene',
].join('|')})`;
const SCRIPT_NEGATION_RES = [
  new RegExp(`(?:${NEGATION_BEFORE_NAME_SCRIPT.join('|')})\\s*${RETINOID_NAME_NEXT_TO_NEGATION}`),
  new RegExp(`${RETINOID_NAME_NEXT_TO_NEGATION}\\s*(?:${NEGATION_AFTER_NAME_SCRIPT.join('|')})`),
  // Russian: без / не содержит as a word of its own, before the name (ретинола, ретиноидов ...).
  /(?<![а-яё])(?:без|не\s+содержит)\s+(?:[а-яё]+\s+)?(?:ретин|третиноин|адапален|трифаротен)[а-яё]*/,
];

// ---------------------------------------------------------------------------------------------
// Normalisation.

const TAG_CHAR_RE = /[\u{E0000}-\u{E007F}]/gu;
const ZERO_WIDTH_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u206A-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;
const CONFUSABLES = {
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't',
  'у': 'y', 'х': 'x', 'і': 'i', 'ї': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w', 'ɡ': 'g',
  'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x',
  'ı': 'i', 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe',
  // small capitals, which NFKC leaves alone
  'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h', 'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k',
  'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w',
  'ʏ': 'y', 'ᴢ': 'z',
  'ɑ': 'a', 'ɩ': 'i', 'ɵ': 'o', 'ʋ': 'u',
};
// Cherokee letters that look like Latin capitals (Unicode confusables), in both cases.
for (const [cherokee, latin] of Object.entries({
  'Ꭺ': 'a', 'Ᏼ': 'b', 'Ꮯ': 'c', 'Ꭰ': 'd', 'Ꭼ': 'e', 'Ꮐ': 'g', 'Ꮋ': 'h', 'Ꭻ': 'j', 'Ꮶ': 'k', 'Ꮮ': 'l', 'Ꮇ': 'm',
  'Ꮲ': 'p', 'Ꭱ': 'r', 'Ꮪ': 's', 'Ꭲ': 't', 'Ꮩ': 'v', 'Ꮃ': 'w', 'Ꮓ': 'z', 'Ꭹ': 'y',
})) {
  CONFUSABLES[cherokee] = latin;
  CONFUSABLES[cherokee.toLowerCase()] = latin;
}
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g');

// Enclosed letters NFKC leaves alone (negative circled / squared, regional indicators): letters.
const ENCLOSED_LETTER_RE = /[\u{1F150}-\u{1F169}\u{1F170}-\u{1F189}\u{1F1E6}-\u{1F1FF}]/gu;
function enclosedLetter(ch) {
  const cp = ch.codePointAt(0);
  const base = cp >= 0x1f1e6 ? 0x1f1e6 : cp >= 0x1f170 ? 0x1f170 : 0x1f150;
  return String.fromCharCode(97 + cp - base);
}

function scriptView(text) {
  return String(text == null ? '' : text)
    .replace(ENCLOSED_LETTER_RE, enclosedLetter)
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .replace(TAG_CHAR_RE, '')
    .toLowerCase();
}

// A decimal percentage is read as its value before punctuation becomes a space, so "1.0%" is "1%",
// never "1 0%" with a "0%" absence in it; "0.0%" and "0.00%" are "0%". Only a point is a decimal
// mark here: "spf 30,0% retinol" may be a list, and a missed "no" is the costlier mistake.
const DECIMAL_PERCENT_RE = /(?<![\d.])(\d+)\.(\d+)(?=\s?%)/g;

const SYMBOL_LETTERS = { '@': 'a', '€': 'e', $: 's', '!': 'i', '|': 'l' };
function latinView(script) {
  return script
    .replace(DECIMAL_PERCENT_RE, (m, whole, fraction) => String(Number(`${whole}.${fraction}`)))
    .replace(CONFUSABLE_RE, (ch) => CONFUSABLES[ch] || ch)
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .replace(/[’'`´]/g, '')
    // a symbol standing for a letter inside a word: ret!nol, r€tinol
    .replace(/(?<=[a-z])[@€$!|](?=[a-z])/g, (ch) => SYMBOL_LETTERS[ch])
    .replace(/[^a-z0-9%]+/g, ' ')
    .trim();
}

// Digits used as letters ("r3tin0l free").
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' };
function deLeet(latin) {
  return latin.replace(/[a-z0-9]+/g, (token) => (/[a-z]/.test(token) ? token.replace(/[013457]/g, (d) => LEET[d]) : token));
}

// Tokens, with runs of single letters joined ("r e t i n o l" -> "retinol").
function latinTokens(latin) {
  const raw = latin.split(' ').filter(Boolean);
  const out = [];
  let run = '';
  for (const token of raw) {
    if (/^[a-z]$/.test(token)) {
      run += token;
      continue;
    }
    if (run) {
      out.push(run);
      run = '';
    }
    out.push(token);
  }
  if (run) out.push(run);
  return out;
}

const RE = {
  negationBeforeLatin: new RegExp(`(?:^|\\s)(?:${NEGATION_BEFORE_NAME_LATIN.join('|')})${NEGATION_FILLER}\\s+${RETINOID_NAME_FOR_NEGATION}(?=\\s|$)`),
  negationAfterLatin: new RegExp(
    `(?:^|\\s)${RETINOID_NAME_FOR_NEGATION}${RETINOID_PRODUCT_WORD}\\s+(?:${NEGATION_AFTER_NAME_LATIN.join('|')})(?=\\s|$)`,
  ),
  // A negation that ends the text, after the name, has the name as its object: "retinol serum, don't
  // want", "retinol, never". Followed by anything else it is not ("retinol stopped working").
  negationTailLatin: new RegExp(
    `(?:^|\\s)${RETINOID_NAME_FOR_NEGATION}${RETINOID_PRODUCT_WORD}\\s+(?:i\\s+)?(?:${NEGATION_BEFORE_NAME_LATIN.join('|')})\\s*$`,
  ),
};

function classifyText(text) {
  const script = scriptView(text);
  if (!script.trim()) return new Set();
  const joined = ` ${latinTokens(deLeet(latinView(script))).join(' ')} `;
  const refused =
    RE.negationBeforeLatin.test(joined) ||
    RE.negationAfterLatin.test(joined) ||
    RE.negationTailLatin.test(joined) ||
    SCRIPT_NEGATION_RES.some((re) => re.test(script));
  return new Set(refused ? [RETINOID_REFUSED] : []);
}

// BUDGETS. Request bodies can be large (the JSON limit is 10 MB), so the reader is bounded in what it scans
// and what it keeps. Of an over-long text the start is read. A request over a limit is read up to the limit,
// and what lies beyond it changes nothing.
const MAX_SCAN_STRING_CHARS = 4000; // one message, profile value or query text
const MAX_SCAN_TOTAL_CHARS = 40000; // everything one request's context reader reads
const MAX_SCAN_STRINGS = 200; // strings one request's context reader reads
const MAX_SCAN_ARRAY_ITEMS = 100; // turns in one message list, entries in one list or object
const MAX_SCAN_NODES = 2000; // values (lists, objects, strings) one request's context reader visits
const CLASSIFY_CACHE_MAX = 2000;
const CLASSIFY_CACHE_MAX_KEY_CHARS = 256; // longer texts are classified, never cached

const CLASSIFY_CACHE = new Map();
function classifyTextCached(text) {
  const key = String(text == null ? '' : text);
  if (key.length > CLASSIFY_CACHE_MAX_KEY_CHARS) return classifyText(key);
  const hit = CLASSIFY_CACHE.get(key);
  if (hit) return hit;
  const classes = classifyText(key);
  if (CLASSIFY_CACHE.size >= CLASSIFY_CACHE_MAX) CLASSIFY_CACHE.delete(CLASSIFY_CACHE.keys().next().value);
  CLASSIFY_CACHE.set(key, classes);
  return classes;
}

// ['retinoid_negation'] when this one text (a query or one message) says no to retinoids, else [].
function retinoidSafetyClassesForText(text) {
  return Array.from(classifyTextCached(String(text == null ? '' : text).slice(0, MAX_SCAN_STRING_CHARS)));
}

// ---------------------------------------------------------------------------------------------
// Request context: earlier turns, profiles, constraints and flags.

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const AVOID_KEY_RE = /avoid|allerg|exclu|contraindicat|sensitiv\w*_ingredients|intoleran|blacklist|block/i;
const FLAG_NOT_SET_RE = /^(?:|no|false|none|0|null|unknown|n\/a)$/i;

// The scan budget of the request being read. The reader is synchronous, so one at a time.
let SCAN = null;
const spent = () => SCAN.nodes > MAX_SCAN_NODES || SCAN.strings >= MAX_SCAN_STRINGS || SCAN.chars >= MAX_SCAN_TOTAL_CHARS;

function namesRetinoid(text) {
  const script = scriptView(text);
  return RETINOID_NAME_LATIN.test(` ${latinView(script)} `) || RETINOID_NAME_SCRIPT.test(script);
}

function textRefuses(text, avoided = false) {
  if (spent()) return false;
  const read = text.slice(0, MAX_SCAN_STRING_CHARS);
  SCAN.strings += 1;
  SCAN.chars += read.length;
  return classifyTextCached(read).size > 0 || (avoided && namesRetinoid(read));
}

// The first MAX_SCAN_ARRAY_ITEMS entries of a list or object, as [key, child]. The rest are not copied.
function firstEntries(value) {
  if (Array.isArray(value)) return value.slice(0, MAX_SCAN_ARRAY_ITEMS).map((child) => [null, child]);
  const out = [];
  for (const key in value) {
    if (out.length === MAX_SCAN_ARRAY_ITEMS) break;
    if (Object.prototype.hasOwnProperty.call(value, key)) out.push([key, value[key]]);
  }
  return out;
}

// Any text in here that says no to retinoids, or a retinoid named under a key that lists what to avoid.
function valueRefuses(value, avoided = false) {
  SCAN.nodes += 1;
  if (value == null || spent()) return false;
  if (typeof value === 'string') return textRefuses(value, avoided);
  if (typeof value !== 'object') return false;
  for (const [key, child] of firstEntries(value)) {
    if (valueRefuses(child, avoided || (key !== null && AVOID_KEY_RE.test(key)))) return true;
  }
  return false;
}

// A flag is read by its name: 'avoid_retinoids', ['no_retinol'], { retinol_free: true }. One that is not set says nothing.
function flagRefuses(flags) {
  SCAN.nodes += 1;
  if (flags == null || spent()) return false;
  if (typeof flags === 'string') return textRefuses(flags.replace(/[_-]+/g, ' '));
  if (typeof flags !== 'object') return false;
  for (const [name, value] of firstEntries(flags)) {
    const set = typeof value === 'object' ? value !== null : !FLAG_NOT_SET_RE.test(String(value).trim());
    if (name === null ? flagRefuses(value) : set && flagRefuses(name)) return true;
  }
  return false;
}

// Every turn but a system turn is read, whoever wrote it: a tool or function result is how an integrator passes
// stored user facts, and an assistant turn can restate one.
function messageRefuses(message) {
  if (!isObj(message)) return valueRefuses(message);
  if (String(message.role || '').toLowerCase() === 'system') return false;
  // OpenAI / Anthropic content, Gemini parts, plain text, a recent-query object
  return valueRefuses([message.content, message.text, message.parts, message.query].find((v) => v != null));
}

const MESSAGE_KEYS = [
  'messages', 'conversation', 'history', 'chat_history', 'conversation_messages', 'session_recent_queries', 'recent_queries',
  'contents', 'input',
];
const GOAL_KEYS = ['raw_user_goal', 'user_goal'];
const PROFILE_KEYS = ['user_profile', 'userProfile', 'profile', 'skin_profile', 'skinProfile', 'user'];
// Objects whose keys say what they hold (avoid lists) and whose other strings are read.
const CONSTRAINT_OBJECT_KEYS = ['constraints', 'filters', 'attributes', 'conditions', 'health_conditions'];
const AVOID_LIST_KEYS = ['avoid_ingredients', 'avoidIngredients', 'exclude_ingredients', 'excludeIngredients', 'excluded_ingredients'];
// Every constraint key read (the name code written before the split still reads).
const CONSTRAINT_KEYS = [...CONSTRAINT_OBJECT_KEYS, ...AVOID_LIST_KEYS];
const FLAG_KEYS = ['safety_flags', 'safetyFlags', 'safety', 'health_flags', 'healthFlags'];

function requestContainers(body) {
  const b = isObj(body) ? body : {};
  const payload = isObj(b.payload) ? b.payload : {};
  const search = isObj(payload.search) ? payload.search : {};
  const out = [b, payload, b.metadata, b.context, b.user, payload.search, payload.context, payload.metadata, payload.user, search.context];
  for (const c of [b.context, payload.context, search.context]) {
    if (isObj(c) && isObj(c.session)) out.push(c.session);
  }
  for (const c of [b.context, payload.context]) {
    if (isObj(c) && isObj(c.normalized_need)) {
      out.push(c.normalized_need);
      if (isObj(c.normalized_need.beauty_request)) out.push(c.normalized_need.beauty_request);
    }
  }
  return out.filter(isObj);
}

// Whether the request says no to retinoids OUTSIDE its query text: { classes, sources }.
function retinoidSafetyClassesForRequestContext(body) {
  SCAN = { strings: 0, chars: 0, nodes: 0 };
  const sources = new Set();
  for (const container of requestContainers(body)) {
    const read = (keys, source, refuses) => {
      if (!sources.has(source) && keys.some((key) => refuses(container[key]))) sources.add(source);
    };
    read(MESSAGE_KEYS, 'messages', (value) => {
      // { conversation: { messages: [...] } }, and a bare string input
      const turns = isObj(value) && Array.isArray(value.messages) ? value.messages : value;
      return Array.isArray(turns) && firstEntries(turns).some(([, turn]) => messageRefuses(turn));
    });
    read(['input', ...GOAL_KEYS], 'goal', (value) => typeof value === 'string' && textRefuses(value));
    read(PROFILE_KEYS, 'profile', (value) => isObj(value) && valueRefuses(value));
    read(CONSTRAINT_OBJECT_KEYS, 'constraints', (value) => valueRefuses(value));
    read(AVOID_LIST_KEYS, 'constraints', (value) => valueRefuses(value, true));
    read(FLAG_KEYS, 'safety_flags', flagRefuses);
  }
  return { classes: sources.size > 0 ? [RETINOID_REFUSED] : [], sources: Array.from(sources).sort() };
}

module.exports = {
  RETINOID_REFUSED,
  MAX_SCAN_STRING_CHARS,
  MAX_SCAN_TOTAL_CHARS,
  MAX_SCAN_STRINGS,
  MAX_SCAN_ARRAY_ITEMS,
  MAX_SCAN_NODES,
  NEGATION_BEFORE_NAME_LATIN,
  NEGATION_AFTER_NAME_LATIN,
  NEGATION_BEFORE_NAME_SCRIPT,
  NEGATION_AFTER_NAME_SCRIPT,
  classifyText,
  retinoidSafetyClassesForText,
  retinoidSafetyClassesForRequestContext,
  CONSTRAINT_KEYS,
  _internal: { scriptView, latinView, latinTokens, classifyCacheSize: () => CLASSIFY_CACHE.size, classifyCacheKeys: () => Array.from(CLASSIFY_CACHE.keys()) },
};
