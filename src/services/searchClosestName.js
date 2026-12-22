'use strict';

// CLOSEST NAME: what a brand search answers when no item's name carries every word of it.
//
// queryUnderstanding.js reads "<brand> + four or more other words" as an exact product name, and the canonical SQL then
// requires every one of those words in the item's own name. People and agents add words that are not in any name: "<brand>
// stretch concealer for dry skin", "where can I buy <brand> stretch concealer", "<brand> concealer, dewy, medium coverage".
// Those searches answered with an empty page while the item was in the catalog.
//
// No word list decides which words are extra: a list was tried first, and searches written without sight of it mostly
// stayed empty. THE BRAND'S OWN ITEMS DECIDE. Inside the brand scope, and never outside it:
//   1. an item whose name carries every word answers, alone -- exactly the rule before this module;
//   2. otherwise an item answers when its whole title is in the search, or when it is the kind of product the search
//      names (blush, concealer, ...) and carries a word of it. A search that names a kind gets another kind only when that
//      item's title was typed whole;
//   3. a search that names no kind needs at least MIN_HITS of its words in an item's name, and only the items carrying
//      the most of them answer.
// The SQL is the only authority on who answers: it admits and counts, and each row carries the count. The serving gate and
// the ranker read that mark (CLOSEST_NAME); they never re-derive it. Same contract as searchNameEvidence.js.
//
// The agent is told (CLOSEST_NAME_NOTE): a closest name is not always the product the buyer named.
//
// Flag: SEARCH_CLOSEST_NAME=on (default off). Read per call. Off: the statement, its binds and every answer are unchanged.

const { MIN_TOKEN_LENGTH, NON_DISTINCTIVE, brandTokens, sqlIdentityValue } = require('./searchNameEvidence');

const FLAG = 'SEARCH_CLOSEST_NAME';
const COLUMN = 'closest_name_rank';
// The row's own rank inside the statement: one LATERAL, computed once per row of the brand and read by the filter, the
// ranking and the returned column.
const LATERAL_ALIAS = 'cn';
const RANK_REF = `${LATERAL_ALIAS}.${COLUMN}`;
// The rank of a row whose name carries every word. Above anything a count can reach.
const FULL_NAME = 1000;
const MIN_HITS = 2;
// A long message costs one regex per word per row of the brand.
const MAX_TOKENS = 24;

// Set on a product built from a row this rule admitted: { full } when its name carries every word, else
// { hits, kindHeld }. A Symbol so it cannot reach a response.
const CLOSEST_NAME = Symbol.for('pivota.search.closestName');

// Written for the agent, on every search door. It speaks only of what was found in our own catalog, so it stays true
// beside other sellers' rows, and when the exact product exists but cannot be shown.
const CLOSEST_NAME_NOTE = 'None of the Pivota catalog items found has every word of this search in its name. They are the '
  + 'closest items from this brand. If the buyer named one exact product, check that an item\'s title is that product, or '
  + 'ask the buyer, before you offer it as the one they named.';

function closestNameEnabled(env = process.env) {
  return /^(1|true|on|yes)$/i.test(String(env[FLAG] || '').trim());
}

const escapeRegex = (token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// "lipsticks" is in the name "Lipstick" and the reverse.
const wordPattern = (token) => (/^[a-z]{4,}$/.test(token) ? `${escapeRegex(token.replace(/s$/, ''))}s?` : escapeRegex(token));

/**
 * One SQL expression over a catalog row: NULL when the row does not answer, FULL_NAME when its name carries every word,
 * else the number of words carried, doubled, and one less for a set (so that an item beats the set that contains it when
 * both carry the same words). `null` when the search leaves nothing to compare.
 *
 * COST: the own name reads product_payload unless the stored fold is on, and a brand can hold a thousand rows. The name
 * is therefore computed once per row (the OFFSET 0 subquery) and every word is tested against that text.
 */
function buildClosestNameSql({ anchor, hard, fullNamePatterns, ownNameSql, titleSql, kindPatterns, setPattern, bind }) {
  const words = [...new Set(sqlIdentityValue(anchor).split(' ').filter(Boolean))];
  // A number is a name word at any length ("No. 3"); other short words are not.
  const numbers = words.filter((word) => /^\p{Nd}+$/u.test(word));
  // The words that name a product, as name evidence reads them; the brand is its own hard constraint.
  const brand = brandTokens(hard);
  const tokens = words
    .filter((word) => !brand.has(word)
      && (numbers.includes(word) || (word.length >= MIN_TOKEN_LENGTH && !NON_DISTINCTIVE.has(word))))
    .slice(0, MAX_TOKENS);
  if (!tokens.length || !fullNamePatterns.length) return null;
  const full = fullNamePatterns.map((pattern) => `w.own_name ~ ${bind(pattern)}`).join(' AND ');
  const hits = tokens
    .map((token) => `(CASE WHEN w.own_name ~ ${bind(`(^| )${wordPattern(token)}($| )`)} THEN 1 ELSE 0 END)`)
    .join(' + ');
  // The words of the title, all of them typed. One word is a kind or a shade, not a name.
  const wholeTitle = `(cardinality(h.title_words) >= 2 AND h.title_words <@ ${bind(words)}::text[])`;
  const admitted = kindPatterns.length
    ? `(${wholeTitle} OR (h.hits >= 1 AND h.own_name ~ ${bind(`(^| )(${kindPatterns.join('|')})($| )`)}))`
    : `(${wholeTitle} OR h.hits >= ${MIN_HITS})`;
  const rankSql = `(SELECT CASE WHEN h.is_full THEN ${FULL_NAME}
          WHEN ${admitted} THEN 2 * h.hits - (CASE WHEN h.own_name ~ ${bind(setPattern)} THEN 1 ELSE 0 END) END
        FROM (SELECT w.own_name, w.title_words, (${full}) AS is_full, ${hits} AS hits
          FROM (SELECT ${ownNameSql} AS own_name, string_to_array(${titleSql}, ' ') AS title_words OFFSET 0) w OFFSET 0) h)`;
  return {
    lateralSql: `\n      CROSS JOIN LATERAL (SELECT ${rankSql} AS ${COLUMN} OFFSET 0) ${LATERAL_ALIAS}`,
    // Decides before every other part of the ranking, so that the LIMIT can never cut a better-named row for a worse one.
    rankArmSql: `${RANK_REF} * 100000 +`,
    namesKind: kindPatterns.length > 0,
  };
}

/** Rows as served -> the rows that answer. Decided here, over what can be shown, not over rows the serving filters drop. */
function applyClosestName(rows, { namesKind = false } = {}) {
  if (!rows.length) return rows;
  const rankOf = (row) => Number(row[COLUMN]);
  const best = Math.max(...rows.map(rankOf));
  if (best >= FULL_NAME) return rows.filter((row) => rankOf(row) >= FULL_NAME);
  if (namesKind) return rows.map((row) => ({ ...row, closest_name_kind_held: true }));
  return rows.filter((row) => rankOf(row) === best);
}

/**
 * What the SQL decided about a row this rule admitted; null for every other row. A full name is marked too: the SQL also
 * reads the canonical name a store gives, which the served title may lack, so the serving gate must not judge it again.
 */
function closestNameOf(row) {
  const rank = row ? row[COLUMN] : null;
  if (rank == null) return null;
  if (Number(rank) >= FULL_NAME) return { full: true };
  return { hits: Math.max(0, Math.ceil(Number(rank) / 2)), kindHeld: row.closest_name_kind_held === true };
}

/** Is this product here although its name lacks some word of the search? */
const isClosestOnly = (product) => Boolean(product?.[CLOSEST_NAME] && !product[CLOSEST_NAME].full);

const singular = (word) => (word.length > 3 ? word.replace(/s$/, '') : word);
const wordsOf = (text) => sqlIdentityValue(text).split(' ').filter(Boolean).map(singular);

/**
 * May this product stand although the kind GUESSED from the search is another one? Yes when its name carries every word
 * of the search, so that the guess was read out of a name (as for name evidence), when the SQL held it to the kind
 * the search names, or the search says what the product is: its type, its category's last step, the last word of its
 * title, or its whole title. "Moist cream, calming herbal scent" is guessed a fragrance, and the cream stands on "cream";
 * "nail polish in a soft morning pink" shares two words with a "Soft Morning Body Scrub", which does not.
 */
function closestNameOutranksGuess(product, queryText) {
  const mark = product ? product[CLOSEST_NAME] : null;
  if (!mark) return false;
  if (mark.full || mark.kindHeld) return true;
  const typed = new Set(wordsOf(queryText));
  const title = wordsOf(product.title || product.name);
  if (title.length >= 2 && title.every((word) => typed.has(word))) return true;
  const path = Array.isArray(product.category_path) ? product.category_path.join('/') : product.category_path;
  const leaf = String(path || '').split('/').filter(Boolean).pop() || '';
  const lastTitleWord = title.filter((word) => /^\p{L}{3,}$/u.test(word)).pop() || '';
  return [...wordsOf(product.product_type), ...wordsOf(leaf), lastTitleWord]
    .some((word) => word.length >= 3 && !NON_DISTINCTIVE.has(word) && typed.has(word));
}

module.exports = {
  CLOSEST_NAME,
  CLOSEST_NAME_NOTE,
  COLUMN,
  FLAG,
  FULL_NAME,
  MAX_TOKENS,
  MIN_HITS,
  RANK_REF,
  applyClosestName,
  buildClosestNameSql,
  closestNameEnabled,
  closestNameOf,
  closestNameOutranksGuess,
  isClosestOnly,
};
