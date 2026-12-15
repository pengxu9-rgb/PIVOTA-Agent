'use strict';

/**
 * The User-Agent Pivota declares on its own reads of public store pages: the backend crawler's identity (pivota-backend
 * services/crawl_identity.py, renamed from PivotaBot in be#3087). One value for every gateway reader that names itself:
 * checkoutMeasure's browser and the product-selection store read (src/selection/productOptions.js). A read sent with no
 * User-Agent at all is answered 403 by Cloudflare-fronted stores (staging 12-16, judydoll.com).
 */
const DECLARED_USER_AGENT = 'Mozilla/5.0 (compatible; PivotaAgent/1.0; +https://pivota.cc)';

module.exports = { DECLARED_USER_AGENT };
