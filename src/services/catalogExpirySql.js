'use strict';

// SQL expressions here are internal column references only. PostgreSQL 15
// cannot try_cast a date. Check the calendar before casting any seller text.
// Date-only labels include the printed day (UTC). Timestamps are exclusive.
function validDay(year, month, day) {
  return `CASE WHEN ${year} BETWEEN 1 AND 9999 AND ${month} BETWEEN 1 AND 12
    THEN ${day} BETWEEN 1 AND extract(day FROM make_date(${year}, ${month}, 1) + interval '1 month - 1 day')
    ELSE false END`;
}

function currentOfferSql(payload) {
  const keys = ['expires_at', 'expiration_date', 'expiry_date', 'price_valid_until', 'priceValidUntil'];
  const fields = keys.map(k => `${payload}->>'${k}'`).join(', ');
  // Only look at the price/listing itself. Never inherit another variant's
  // deadline, a merchant credential expiry, or a nested promotion window.
  return `(CASE WHEN ${payload} ?| ARRAY[${keys.map(k => `'${k}'`).join(', ')}] THEN NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY[${fields}]) AS deadlines(raw)
    CROSS JOIN LATERAL (SELECT btrim(raw) AS dt) d
    WHERE nullif(dt, '') IS NOT NULL AND CASE
      WHEN dt !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([Tt ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,6})?)?([Zz]|[+-](0[0-9]|1[0-4]):?[0-5][0-9])?)?$' THEN true
      WHEN NOT (${validDay('left(dt,4)::int', 'substr(dt,6,2)::int', 'substr(dt,9,2)::int')}) THEN true
      WHEN length(dt) = 10 THEN dt::date < (statement_timestamp() AT TIME ZONE 'UTC')::date
      WHEN dt ~ '([Zz]|[+-][0-9]{2}:?[0-9]{2})$' THEN dt::timestamptz <= statement_timestamp()
      ELSE dt::timestamp <= (statement_timestamp() AT TIME ZONE 'UTC') END
  ) ELSE true END)`;
}

function currentListingSql(title, description) {
  // Explicit labels only. Any past lot in a mixed listing requires review.
  // A month with no day is good through month end. Ignore unlabelled dates.
  const copy = `concat_ws(' ', ${title}, ${description})`;
  const marker = '(^|[^a-z])exp(ir(y|ation)([[:space:]]+date)?|[.]?[[:space:]]+date|[.:]|ires?)';
  const month = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)';
  const pattern = `(?:^|[^a-z])exp(?:ir(?:y|ation)(?: +date)?|[.]? +date|[.:]|ires?) *[:-]? *(?:([0-9]{4})-([0-9]{2})-([0-9]{2})|(?:([0-9]{1,2})[- ./]+)?${month}[a-z]*[- ./]+([0-9]{4})|([0-9]{1,2})/([0-9]{1,2})/([0-9]{4}))(?![0-9])`;
  return `(CASE WHEN strpos(lower(${copy}), 'exp') > 0 AND ${copy} ~* '${marker}' THEN NOT EXISTS (
    SELECT 1 FROM regexp_matches(
      regexp_replace(${copy}, '<[^>]*>|&nbsp;|[[:space:]]+', ' ', 'gi'), '${pattern}', 'gi') AS labels(parts)
    CROSS JOIN LATERAL (SELECT coalesce(parts[1],parts[6],parts[9])::int AS yr,
      coalesce(parts[2]::int, parts[7]::int,
        array_position(ARRAY['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'], lower(parts[5]))) AS mo,
      coalesce(parts[3],parts[4],parts[8],'1')::int AS dy) calendar
    WHERE CASE WHEN ${validDay('yr', 'mo', 'dy')} THEN
      CASE WHEN parts[5] IS NOT NULL AND parts[4] IS NULL THEN make_date(yr,mo,1) + interval '1 month - 1 day'
           ELSE make_date(yr,mo,dy) END < (statement_timestamp() AT TIME ZONE 'UTC')::date
      ELSE true END
  ) ELSE true END)`;
}

module.exports = { currentOfferSql, currentListingSql };
