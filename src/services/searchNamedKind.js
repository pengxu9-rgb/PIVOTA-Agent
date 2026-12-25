'use strict';

// THE KIND OF PRODUCT, BY NAME. "Hand cream" was looked for among face creams and "makeup brush" was refused, because a search is
// read by one list (CATEGORY_ALIAS_RULES, queryUnderstanding.js) and products are filed by another (pivota-backend
// services/pdp_category_classifier.py), and the two disagree. There is no third list here: the catalog is asked.
//
// 1. Which words of the search are a kind of product? The ones that END product names ("Rose Hand Cream", "Hand Cream 30ml") or
//    whose products are filed in one place. "Long lasting" and "for dry skin" do neither.
// 2. Where are most of those products filed? If that is where the search looks already, nothing happens at all.
// 3. If not, or if the search knows no category, the products named so are read as well, beside today's read, which stays as it is.
// 4. Order: named so and filed where most of them are; then others that carry every typed word; then named so but filed elsewhere
//    ("Nail Polish Remover", "Body Lotion Gift Set"); then the rest.
//
// The search is never moved to another category. Only one that has none (and would be refused) gets the one the names say.
//
// Flag: SEARCH_NAMED_KIND=1 (default off). Read per call. Needs CANONICAL_CATALOG_STORED_NAME_NORM: without the stored names and
// their index every lookup would read the whole table.

const { NON_DISTINCTIVE, queryNamesMultiProduct, sqlIdentityValue } = require('./searchNameEvidence');
const { identitySql, storedNameNormEnabled } = require('./canonicalSearchQualitySql');
const { storedFoldVerified } = require('./storedNameNormProbe');
const { carriedWords, singular } = require('./searchNameWordsFirst');
const { readLeftOut } = require('./searchLeftOut');
const { createTtlCache } = require('./merchantPurchasabilityClient');
const { requestedProductMode } = require('./requestedProduct');

const FLAG = 'SEARCH_NAMED_KIND';
const namedKindEnabled = (env = process.env) => String(env[FLAG] || '').trim() === '1';

const SMALL = new Set(['the', 'a', 'an', 'and', 'or', 'for', 'with', 'without', 'in', 'on', 'of', 'to', 'my', 'by', 'from', 'at', 'no', 'not', 'nor', 'that',
  'which', 'is', 'it', 'i', 'me', 'please', 'under', 'over', 'around', 'below', 'like', 'free', 'best', 'good', 'some', 'any']);
/** The switch is on and the stored names can be used. */
const namedKindReady = async (query) => namedKindEnabled() && storedNameNormEnabled() && storedFoldVerified(query);

// In-process mark of a product the second read found. A Symbol never reaches an answer.
const NAMED_KIND = Symbol.for('pivota.search.namedKind');
const MAX_WORDS = 14;
const MAX_PHRASES = 8;
// How deep the second read goes: canonicalCatalogSearch.js reads four products for each of these, so 60, three pages. Some listings
// carry 80 KB of details each, so every row costs time.
const READ_DEPTH = 15;

/**
 * The parts of a search between its small words, each with the word pairs and the single words that may name the kind.
 * "Cream foundation with spf" is [cream foundation] and [spf]. "Leave in conditioner" is one part: a small word between two others.
 */
function partsOf(queryText, contract) {
  // "Day cream without spf" does not ask for sun care.
  const { words } = readLeftOut(queryText, contract?.hard_constraints);
  const out = new Set(words.flatMap((word) => word.split(' ')));
  const names = (word) => Boolean(word) && !SMALL.has(word) && !/^\d/.test(word) && !out.has(singular(word));
  const parts = [];
  let left = MAX_WORDS;
  for (const chunk of String(queryText || '').split(/[,;:!?()|]+|\.(?=\s|$)|\s[-\u2013\u2014+&/]\s/u)) {
    const text = sqlIdentityValue(chunk).split(' ').filter(Boolean).slice(0, left);
    left -= text.length;
    let part = null;
    text.forEach((word, i) => {
      if (!names(word)) { part = null; return; }
      if (!part) {
        part = { pairs: [], singles: [] };
        parts.push(part);
      }
      if (word.length > 2) part.singles.push(word);
      if (names(text[i + 1])) part.pairs.push(`${word} ${text[i + 1]}`);
      else if (/^(?:in|on|off|up)$/.test(text[i + 1] || '') && names(text[i + 2])) part.pairs.push(`${word} ${text[i + 1]} ${text[i + 2]}`);
    });
  }
  return parts;
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stem = (phrase) => [...phrase.split(' ').slice(0, -1), singular(phrase.split(' ').at(-1))].join(' ');
const likeOf = (phrase) => `%${stem(phrase).replace(/[\\%_]/g, '\\$&')}%`;
const nameRe = (phrase) => `(^| )${escapeRe(stem(phrase))}(e?s)?($| )`;
// The end of a name, but for a size ("Hand Cream 30 ml").
const endRe = (phrase) => `(^| )${escapeRe(stem(phrase))}(e?s)?( [0-9]+( ?[a-z]{1,3})?)*$`;

/** How many products carry each phrase in their name (`whole`: and every word of `mustOf`), how many names end with it, and where they are filed. */
async function census(list, query, mustOf) {
  const phrases = [...new Set(list)].slice(0, MAX_PHRASES);
  if (!phrases.length) return [];
  const params = [];
  const bind = (value) => { params.push(value); return `$${params.length}`; };
  const every = (phrase) => mustOf(phrase).map((word) => `p.name_norm ~ ${bind(nameRe(word))}`).join(' AND ') || 'true';
  const sql = phrases.map((phrase, i) => `(SELECT ${i} AS i, lower(coalesce(p.category_path, '')) AS path, count(*)::int AS n,
      count(*) FILTER (WHERE ${identitySql('p.title')} ~ ${bind(endRe(phrase))})::int AS ends, count(*) FILTER (WHERE ${every(phrase)})::int AS whole
    FROM catalog_products p WHERE p.name_norm LIKE ${bind(likeOf(phrase))} AND p.name_norm ~ ${bind(nameRe(phrase))} GROUP BY 2)`).join(' UNION ALL ');
  const { rows } = await query(sql, params);
  const sum = (of, key) => of.reduce((total, row) => total + row[key], 0);
  return phrases.map((phrase, i) => {
    const mine = rows.filter((row) => row.i === i);
    // "beauty" alone says as little as nothing.
    const filed = mine.filter((row) => row.path.includes('/'));
    const at = (depth) => {
      const by = new Map();
      for (const row of filed) {
        const key = row.path.split('/').slice(0, depth).join('/');
        by.set(key, (by.get(key) || 0) + row.n);
      }
      return [...by].sort((a, b) => b[1] - a[1])[0] || [null, 0];
    };
    const n = sum(mine, 'n');
    const known = sum(filed, 'n');
    // The exact place, or the shelf above it when the products are spread over its places.
    const [leaf, inLeaf] = at(9);
    const [shelf, inShelf] = at(3);
    const [path, inPath] = inLeaf >= known / 2 ? [leaf, inLeaf] : [shelf, inShelf];
    return { phrase, n, whole: sum(mine, 'whole'), ends: n ? sum(mine, 'ends') / n : 0, known, path, share: known ? inPath / known : 0, filed };
  }).filter((found) => found.n > 0);
}

/** A kind of product, as far as the names can tell. */
function isKind({ n, ends, known, share }) {
  if (known >= 3 && share >= 0.7) return true;
  return n >= 3 && ends >= 0.5 && (share >= 0.5 || known < n * 0.3);
}

const within = (path, prefix) => `${path}/`.startsWith(`${String(prefix).replace(/\/+$/, '')}/`);

const isRefused = (contract) => contract.target_domain !== 'beauty' || contract.query_class === 'ambiguous_or_non_shopping';

/** The contract to search by: the same one, unless it would refuse a search whose kind the names know. */
function contractForKind(contract, kind) {
  if (!kind || !isRefused(contract)) return contract;
  return {
    ...contract, target_domain: 'beauty', query_class: 'category_browse', clarification_allowed: false,
    hard_constraints: { ...contract.hard_constraints, category_path_prefix: kind.filed ? `${kind.filed}/` : null },
  };
}

/** The same contract with the category the names say, for the rules that only order the page ("day cream without spf" is no sun care). */
function orderingContract(contract, kind) {
  return kind?.filed && contract ? { ...contract, hard_constraints: { ...contract.hard_constraints, category_path_prefix: `${kind.filed}/` } } : contract;
}

/**
 * The kind this search names, when today's search looks elsewhere for it or not at all; otherwise null.
 * `beautyWords`: the search uses words of beauty. Without them, only a kind that is filed under beauty counts.
 * Throws when the database does. A search asks through rememberedKind.
 */
async function findNamedKind({ queryText, contract, query, beautyWords = true } = {}) {
  const hard = contract?.hard_constraints;
  if (!namedKindEnabled() || !String(queryText || '').trim() || !hard || hard.brand || hard.exact_product_anchor) return null;
  if (contract.query_understanding?.hard_negatives?.non_merchandise_query === true) return null;
  const parts = partsOf(queryText, contract);
  if (!parts.length || !(await namedKindReady(query))) return null;
  const refused = isRefused(contract);
  const known = beautyWords || !refused;
  const { words, typed } = readLeftOut(queryText, hard);
  const wanted = typed.filter((word) => !SMALL.has(word) && !words.includes(word));
  // "Snorkel mask" is no face mask and "printer toner" no toner. Where the search itself knows no category, a kind of one word
  // counts only when some product carries the words beside it too; without a word of beauty, every word of the search.
  const mustOf = (phrase) => {
    if (!known) return wanted;
    if (!refused || phrase.includes(' ')) return [];
    return (parts.find((part) => part.singles.includes(phrase))?.singles || []).filter((word) => !NON_DISTINCTIVE.has(word));
  };
  const usable = (found) => found.whole > 0;
  const pairs = (await census(parts.flatMap((part) => part.pairs), query, mustOf)).filter(usable);
  let alone = null;
  let best = null;
  // The kind stands first: "foundation with spf", "body wash for a gift".
  for (const part of parts) {
    best = pairs.filter((found) => part.pairs.includes(found.phrase) && isKind(found)).sort((a, b) => b.ends - a.ends || b.n - a.n)[0];
    if (best) break;
    alone ||= (await census(parts.flatMap((each) => each.singles), query, mustOf)).filter(usable);
    // Of single words the last is the kind ("cream foundation"), and only if it ends names: "hand" is filed in one place too.
    best = alone.filter((found) => part.singles.includes(found.phrase) && isKind(found) && found.ends >= 0.3)
      .sort((a, b) => part.singles.lastIndexOf(b.phrase) - part.singles.lastIndexOf(a.phrase))[0];
    if (best) break;
  }
  // One product that carries the whole phrase is a better answer than none.
  const first = parts.map((part) => pairs.filter((found) => part.pairs.includes(found.phrase)).at(-1)).find(Boolean);
  if (!best && refused) best = first || (beautyWords && parts.length === 1 && parts[0].singles.length === 1 && alone?.[0]);
  if (!best) return null;
  // Many names carry "green tea" and none ends with it: it says what is in them, not what they are.
  if (!known && requestedProductMode() === 'strict' && best.n >= 5 && best.ends < 0.1 && !isKind(best)) return null;
  const sure = isKind(best) && best.known >= best.n * 0.3;
  const filed = sure ? best.path : null;
  // "Cuticle oil" has no word of beauty either, but it is the whole search, and what is named so is filed under beauty if anywhere.
  const nothingElse = best.known > 0 && best.filed.every((row) => within(row.path, 'beauty')) && best.phrase.split(' ').length === wanted.length;
  if (filed ? !within(filed, 'beauty') : !known && !nothingElse) return null;
  const prefix = hard.category_path_prefix;
  if (prefix) {
    if (best.filed.reduce((sum, row) => sum + (within(row.path, prefix) ? row.n : 0), 0) >= Math.max(1, best.known / 2)) return null;
    // One word never overrules the category a search has ("tan foam", "beard wash"). It adds products filed nowhere ("deodorant").
    if (filed && !best.phrase.includes(' ')) return null;
  }
  const { phrase } = best;
  return { phrase, filed, where: (bind) => namedKindWhere(phrase, bind) };
}

// What the lookup said is kept for five minutes, in this process, so a next page or the same search does not ask the catalog again. A
// lookup that was given up is kept for five seconds only: the door asks in two places for one search, and would wait twice. Not
// longer: the pages of a search are answered by different servers, and one that remembers its bad moment would differ from the others.
const REMEMBER_MS = 5 * 60 * 1000;
const GIVEN_UP_MS = 5000;
const answers = createTtlCache({ maxEntries: 500 });

/** What findNamedKind says, remembered; throws as it does. `limited(lookup)` runs the lookup and throws when its time is over. */
function rememberedKind({ queryText, contract, beautyWords, query }, limited) {
  // Everything the lookup reads. Not the market: it does not matter here, and one place of the door knows it before the other.
  const key = JSON.stringify([queryText, beautyWords, contract?.target_domain, contract?.query_class, { ...contract?.hard_constraints, market: null },
    contract?.query_understanding?.hard_negatives?.non_merchandise_query]);
  let answer = answers.get(key);
  if (!answer) {
    answer = limited(() => findNamedKind({ queryText, contract, beautyWords, query }));
    // Searches asked for at the same time wait for the same lookup.
    answers.set(key, answer, REMEMBER_MS);
    answer.catch(() => answers.set(key, answer, GIVEN_UP_MS));
  }
  return answer;
}

/** The WHERE of the second read: products named so, filed under beauty or nowhere. */
function namedKindWhere(phrase, bind) {
  return `p.name_norm LIKE ${bind(likeOf(phrase))} AND p.name_norm ~ ${bind(nameRe(phrase))}`
    + " AND (p.category_path LIKE 'beauty/%' OR coalesce(p.category_path, '') IN ('', 'beauty'))";
}

/** The same products in the order above. The same array when no kind was found. */
function namedKindFirst(products, { queryText, kind, contract } = {}) {
  if (!kind) return products;
  const { words, typed } = readLeftOut(queryText, contract?.hard_constraints);
  const wanted = typed.filter((word) => !SMALL.has(word) && !words.includes(word));
  const phrase = new RegExp(nameRe(kind.phrase));
  const setAsked = queryNamesMultiProduct(queryText);
  const more = wanted.length > kind.phrase.split(' ').filter((word) => !SMALL.has(word)).length;
  // "Eye cream free from fragrance, caffeine or retinol": after a word left out, nobody can tell which of the others are wanted.
  const doubtful = words.length > 0;
  const place = (product) => {
    const name = sqlIdentityValue(`${product?.title || product?.name || ''} ${product?.product_type || ''}`);
    const carried = carriedWords(product, wanted);
    if (!phrase.test(name)) return carried === wanted.length ? 1000 : 3000;
    const path = [product?.category_path || []].flat().join('/').toLowerCase();
    const set = !setAsked && queryNamesMultiProduct(product?.title || product?.name || '');
    // "Nail polish remover": the kind found is nail polish, the remover is filed elsewhere, and it is what was asked for.
    const whole = more && !doubtful && carried === wanted.length;
    const less = doubtful ? 0 : carried;
    if (set || (kind.filed && path.includes('/') && !within(path, kind.filed) && !whole)) return 2000 - less;
    return (kind.filed && !path.includes('/') && !whole ? 500 : 0) - less;
  };
  return products.map((product, i) => ({ product, i, at: place(product) })).sort((a, b) => a.at - b.at || a.i - b.i).map(({ product }) => product);
}

module.exports = { FLAG, NAMED_KIND, READ_DEPTH, _forgetForTest: () => answers.clear(), contractForKind, findNamedKind, namedKindEnabled, namedKindFirst, namedKindReady, orderingContract, partsOf, rememberedKind };
