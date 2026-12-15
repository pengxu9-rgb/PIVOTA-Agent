'use strict';

/*
 * Basket settings (ADR-035 D7). Read per call; never logged.
 *
 *   AGENT_PRODUCT_BASKET_ENABLED   the dial: `create_basket` is listed and answers only while it is on AND the picker
 *                                  is fully configured (src/selection/config.js): the basket page lives on the same
 *                                  host, signs its links with the same secret (under its own prefix,
 *                                  src/basket/token.js) and reads the backend with the same internal key.
 */

const selectionConfig = require('../selection/config');

const TRUTHY = new Set(['1', 'true', 'on', 'yes']);

function isEnabled(env = process.env) {
  return TRUTHY.has(String(env.AGENT_PRODUCT_BASKET_ENABLED || '').trim().toLowerCase());
}

/** True only while the dial is on and every piece the picker needs is configured. Never throws. */
function available(env = process.env) {
  try {
    return isEnabled(env) && selectionConfig.available(env);
  } catch {
    return false;
  }
}

module.exports = {
  available, isEnabled, linkSecret: selectionConfig.linkSecret, publicBaseUrl: selectionConfig.publicBaseUrl,
};
