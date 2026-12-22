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
// The SQL is the only authority: it admits and counts, and each row carries the count. The serving gate and the ranker
// read that mark (CLOSEST_NAME_HITS); they never re-derive it. Same contract as searchNameEvidence.js.
//
// Flag: SEARCH_CLOSEST_NAME=on (default off). Read per call. Off: the statement, its binds and every answer are unchanged.

const { MIN_TOKEN_LENGTH, NON_DISTINCTIVE, brandTokens, sqlIdentityValue } = require('./searchNameEvidence');

const FLAG = 'SEARCH_CLOSEST_NAME';
const COLUMN = 'closest_name_rank';
// The rank of a row whose name carries every word. Above anything a count can reach.
const FULL_NAME = 1000;
const MIN_HITS = 2;
// A long message costs one regex per word per row of the brand.
const MAX_TOKENS = 24;

// Set on a product built from a row this rule admitted WITHOUT every word. A Symbol so it cannot reach a response.
const CLOSEST_NAME_HITS = Symbol.for('pivota.search.closestNameHits');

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
  return { rankSql, namesKind: kindPatterns.length > 0 };
}

/** Rows as served -> the rows that answer. Decided here, over what can be shown, not over rows the serving filters drop. */
function applyClosestName(rows, { namesKind = false } = {}) {
  if (!rows.length) return rows;
  const rankOf = (row) => Number(row[COLUMN]);
  const best = Math.max(...rows.map(rankOf));
  if (best >= FULL_NAME) return rows.filter((row) => rankOf(row) >= FULL_NAME);
  return namesKind ? rows : rows.filter((row) => rankOf(row) === best);
}

/** The words a row's name carries, for a row admitted without all of them; null for every other row. */
function closestNameHits(row) {
  const rank = row ? row[COLUMN] : null;
  if (rank == null || Number(rank) >= FULL_NAME) return null;
  return Math.max(0, Math.ceil(Number(rank) / 2));
}

module.exports = {
  CLOSEST_NAME_HITS,
  COLUMN,
  FLAG,
  FULL_NAME,
  MAX_TOKENS,
  MIN_HITS,
  applyClosestName,
  buildClosestNameSql,
  closestNameEnabled,
  closestNameHits,
};
