'use strict';

// liveListingRules.linkHostRelation: what a door link's OTHER host is to the host the door was read at, as one fixed
// code. Pure; called only for a link that is not sameHost. Hosts here are zq-*.invalid / zq-*.local, Shopify's own
// names, or a myshopify tenant name; no real store.

const test = require('node:test');
const assert = require('node:assert/strict');
const { linkHostRelation, LINK_HOST_RELATIONS, sameHost } = require('../src/services/liveLane/liveListingRules');

const DOOR = 'zq-alpha.invalid';

for (const [link, door, want] of [
  // one seller domain, a subdomain either way, www. on either side aside
  [`checkout.${DOOR}`, DOOR, 'same_domain'],
  [`shop.${DOOR}`, `www.${DOOR}`, 'same_domain'],
  [DOOR, `en-us.${DOOR}`, 'same_domain'],
  [`a.b.${DOOR}`, `c.${DOOR}`, 'same_domain'],
  ['CHECKOUT.ZQ-ALPHA.INVALID.', DOOR, 'same_domain'],
  // a myshopify name is that, whatever the door host is, and before any domain rule
  ['zq-alpha.myshopify.com', DOOR, 'myshopify'],
  ['zq-alpha.myshopify.com', 'zq-beta.myshopify.com', 'myshopify'],
  ['www.zq-alpha.myshopify.com', DOOR, 'myshopify'],
  ['ZQ-ALPHA.MYSHOPIFY.COM.', DOOR, 'myshopify'],
  // Shopify's own hosts
  ['shop.app', DOOR, 'shopify'],
  ['pay.shop.app', DOOR, 'shopify'],
  ['shopify.com', DOOR, 'shopify'],
  ['checkout.shopify.com', DOOR, 'shopify'],
  ['SHOP.APP.', DOOR, 'shopify'],
  // names that only look like Shopify's
  ['notshopify.com', DOOR, 'other_domain'],
  ['shop.app.zq-other.invalid', DOOR, 'other_domain'],
  ['myshopify.com.zq-other.invalid', DOOR, 'other_domain'],
  ['zqshop.app', DOOR, 'other_domain'],
  ['zqmyshopify.com', DOOR, 'other_domain'],
  // two seller domains
  ['zq-other.invalid', DOOR, 'other_domain'],
  ['zq-alpha.co.uk', 'zq-alpha.invalid', 'other_domain'],
  [`m.zq-alpha.co.uk`, 'zq-alpha.co.uk', 'same_domain'],
  // a side with no seller domain both backend rules agree on
  ['zq-alpha.local', DOOR, 'domain_unread'],
  [DOOR, 'zq-alpha.internal', 'domain_unread'],
  ['', DOOR, 'domain_unread'],
  [`checkout.${DOOR}`, '', 'domain_unread'],
  [`checkout.${DOOR}`, undefined, 'domain_unread'],
  [`checkout.${DOOR}`, 'WWW.ZQ-ALPHA.INVALID.', 'same_domain'],
]) {
  test(`linkHostRelation(${JSON.stringify(link)}, ${JSON.stringify(door)}) is ${want}`, () => {
    assert.equal(linkHostRelation(link, door), want);
    assert.ok(LINK_HOST_RELATIONS.includes(want));
  });
}

test('every relation is a fixed code that names no host, and the list is frozen', () => {
  assert.ok(Object.isFrozen(LINK_HOST_RELATIONS));
  assert.deepEqual([...LINK_HOST_RELATIONS].sort(), ['domain_unread', 'myshopify', 'other_domain', 'same_domain', 'shopify']);
  for (const r of LINK_HOST_RELATIONS) assert.match(r, /^[a-z_]+$/);
});

test('a value that is not a string reads as no seller domain, never a throw', () => {
  for (const v of [undefined, null, 7, {}, []]) assert.equal(linkHostRelation(v, DOOR), 'domain_unread');
});

test('the shadow asks it only for a link that is not sameHost (www. aside): such a pair is never same_domain by accident', () => {
  assert.equal(sameHost(`www.${DOOR}`, DOOR), true);
  assert.equal(sameHost(`checkout.${DOOR}`, DOOR), false);
});
