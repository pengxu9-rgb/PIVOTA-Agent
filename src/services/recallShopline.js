'use strict';

const { storedSource } = require('./recallStoredSource');

// Backend migration 335 keeps each granted copy separate. A source id names
// one entitlement and configuration. Require it explicitly, never discover
// sources or fall back to the example sandbox. Product.seller_domain is NULL
// today. Join its merchant id to the CURRENT merchant snapshot of that source.
// Missing seller, brand, page, currency or seller admission yields no link.
const SQL = `
  SELECT r.title, m.seller_domain AS merchant_domain,
         COALESCE(r.body->>'url', r.body #>> '{variants,0,url}') AS product_url
  FROM public.ucp_feed_polls p
  JOIN public.ucp_feed_snapshots s ON s.source = p.source AND s.active AND NOT s.merchant_feed
  JOIN public.ucp_feed_records r ON r.source = s.source AND r.feed = s.feed AND r.snapshot_id = s.snapshot_id
  JOIN public.ucp_feed_snapshots ms ON ms.source = s.source AND ms.active AND ms.merchant_feed
  JOIN public.ucp_feed_merchants m ON m.source = ms.source AND m.feed = ms.feed
    AND m.snapshot_id = ms.snapshot_id AND m.merchant_id = r.merchant_id
  WHERE p.source = $5 AND p.mode = 'on' AND p.last_status IN ('published', 'unchanged')
    AND p.last_success = p.updated_at AND p.next_at > now()
    AND s.market = $2 AND r.market = $2 AND s.currency = $3 AND r.currency = $3
    AND r.title ILIKE $1
    AND m.seller_domain IS NOT NULL AND (r.seller_domain IS NULL OR r.seller_domain = m.seller_domain)
    AND (SELECT d.show FROM public.seller_may_show(m.seller_domain,
         CASE WHEN jsonb_typeof(r.body->'brand') = 'string' THEN r.body->>'brand'
              WHEN jsonb_typeof(r.body #> '{brand,name}') = 'string' THEN r.body #>> '{brand,name}' END,
         r.market, NULL) d)
  ORDER BY similarity(lower(r.title), lower($4)) DESC, r.title, r.feed, r.product_id
  LIMIT 20`;

function createShoplineSource(queryWithBudget, env = process.env) {
  return storedSource({
    name: 'shopline', sql: SQL, queryWithBudget, env,
    scope: () => {
      const source = env.RECALL_SHOPLINE_SOURCE?.trim();
      return source ? [source] : null;
    },
  });
}

module.exports = { createShoplineSource };
