'use strict';

// SQL expressions here are internal column references only. PostgreSQL 15
// cannot try_cast a date. Check the calendar before casting any seller text.
// Date-only labels include the printed day (UTC). Timestamps are exclusive.
function validDay(year, month, day) {
  return `CASE WHEN ${year} BETWEEN 1 AND 9999 AND ${month} BETWEEN 1 AND 12
    THEN ${day} BETWEEN 1 AND extract(day FROM make_date(${year}, ${month}, 1) + interval '1 month - 1 day')
    ELSE false END`;
}

const QUOTE_EXPIRY_KEYS = Object.freeze(['expires_at', 'price_valid_until', 'priceValidUntil']);
const PHYSICAL_LOT_EXPIRY_KEYS = Object.freeze(['expiration_date', 'expiry_date']);
const ALL_OFFER_EXPIRY_KEYS = Object.freeze(['expires_at', 'expiration_date', 'expiry_date', 'price_valid_until', 'priceValidUntil']);

function currentPayloadKeysSql(payload, keys, paths = null) {
  const fields = paths
    ? paths.flatMap(path => keys.map(key => `${payload}#>>'{${path}${key}}'`)).join(', ')
    : keys.map(key => `${payload}->>'${key}'`).join(', ');
  const present = paths
    ? `coalesce(${fields}) IS NOT NULL`
    : `${payload} ?| ARRAY[${keys.map(k => `'${k}'`).join(', ')}]`;
  // Only look at the price/listing itself. Never inherit another variant's
  // deadline, a merchant credential expiry, or a nested promotion window.
  // Accept YYYY-MM-DD, YYYY.MM.DD, and YYYY/MM/DD date-only strings as well as ISO timestamps.
  return `(CASE WHEN ${present} THEN NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY[${fields}]) AS deadlines(raw)
    CROSS JOIN LATERAL (SELECT btrim(raw) AS dt) d
    WHERE nullif(dt, '') IS NOT NULL AND CASE
      WHEN dt !~ '^[0-9]{4}[-./][0-9]{2}[-./][0-9]{2}([Tt ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,6})?)?([Zz]|[+-](0[0-9]|1[0-4]):?[0-5][0-9])?)?$' THEN true
      WHEN NOT (${validDay('left(dt,4)::int', 'substr(dt,6,2)::int', 'substr(dt,9,2)::int')}) THEN true
      WHEN length(dt) = 10 THEN make_date(left(dt,4)::int, substr(dt,6,2)::int, substr(dt,9,2)::int) < (statement_timestamp() AT TIME ZONE 'UTC')::date
      WHEN dt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' AND dt ~ '([Zz]|[+-][0-9]{2}:?[0-9]{2})$' THEN dt::timestamptz <= statement_timestamp()
      WHEN dt ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN dt::timestamp <= (statement_timestamp() AT TIME ZONE 'UTC')
      ELSE true END
  ) ELSE true END)`;
}

function currentQuoteSql(payload) {
  return currentPayloadKeysSql(payload, QUOTE_EXPIRY_KEYS);
}

function currentPhysicalLotSql(payload, paths = null) {
  return currentPayloadKeysSql(payload, PHYSICAL_LOT_EXPIRY_KEYS, paths);
}

function currentOfferSql(payload) {
  return currentPayloadKeysSql(payload, ALL_OFFER_EXPIRY_KEYS);
}

function currentListingSql(title, description) {
  // Explicit labels only. Any past lot in a mixed listing requires review.
  // A month with no day is good through month end. Ignore unlabelled dates.
  // Supports YYYY-MM-DD, YYYY.MM.DD, YYYY/MM/DD (common on K-beauty/J-beauty listings),
  // DD Mon YYYY / Mon YYYY, and slash dates (MM/DD/YYYY or unambiguous DD/MM/YYYY when first part > 12).
  const copy = `concat_ws(' ', ${title}, ${description})`;
  // Match the full marker after removing HTML. A tag or &nbsp; may separate EXP from the date.
  const marker = '(?:^|[^a-z])exp(?:ir(?:y|ation)(?:[[:space:]]+date)?|[.]?[[:space:]]+date|[.:]|[]]|ires?|[[:space:]]+)';
  const month = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)';
  const pattern = `${marker} *[:-]? *(?:([0-9]{4})[-./]([0-9]{1,2})[-./]([0-9]{1,2})|(?:([0-9]{1,2})[- ./]+)?${month}[a-z]*[- ./]+([0-9]{4})|([0-9]{1,2})/([0-9]{1,2})/([0-9]{4})|([0-9]{4}) *年 *([0-9]{1,2}) *月 *([0-9]{1,2}) *日)(?![0-9])`;
  // Keep ordinary words like "experience" off the full HTML/date scan.
  // After EXP every accepted marker either begins with 'ir' or a nonletter
  // (including the start of an HTML tag or encoded space).
  return `(CASE WHEN strpos(lower(${copy} COLLATE "C"), 'exp') > 0
       AND ${copy} ~* '(^|[^a-z])exp([^a-z]|ir)' THEN NOT EXISTS (
    SELECT 1 FROM regexp_matches(
      regexp_replace(${copy}, '<[^>]*>|&(?:nbsp|#0*160|#x0*a0);|[[:space:]\u00a0\u202f]+', ' ', 'gi'), '${pattern}', 'gi') AS labels(parts)
    CROSS JOIN LATERAL (SELECT
      coalesce(parts[1],parts[6],parts[9],parts[10])::int AS yr,
      CASE
        WHEN parts[7] IS NOT NULL AND parts[7]::int > 12 AND parts[8]::int BETWEEN 1 AND 12 THEN parts[8]::int
        ELSE coalesce(parts[2]::int, parts[7]::int, parts[11]::int,
          array_position(ARRAY['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'], lower(parts[5])))
      END AS mo,
      CASE
        WHEN parts[7] IS NOT NULL AND parts[7]::int > 12 AND parts[8]::int BETWEEN 1 AND 12 THEN parts[7]::int
        ELSE coalesce(parts[3],parts[4],parts[8],parts[12],'1')::int
      END AS dy) calendar
    WHERE CASE WHEN ${validDay('yr', 'mo', 'dy')} THEN
      CASE WHEN parts[5] IS NOT NULL AND parts[4] IS NULL THEN make_date(yr,mo,1) + interval '1 month - 1 day'
           ELSE make_date(yr,mo,dy) END < (statement_timestamp() AT TIME ZONE 'UTC')::date
      ELSE true END
  ) ELSE true END)`;
}

module.exports = { currentOfferSql, currentQuoteSql, currentPhysicalLotSql, currentListingSql };
