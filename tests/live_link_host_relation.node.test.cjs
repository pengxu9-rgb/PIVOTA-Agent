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

// pageOnDoorDomain: may a door's PAGE link on another host pass under LIVE_LANE_PAGE_LINK_RULE=same_domain? Only on the
// door's registrable domain AND with one side that domain itself (owner 2026-12-10, plan tightened with the controller).
const { pageOnDoorDomain } = require('../src/services/liveLane/liveListingRules');

for (const [link, door, want, why] of [
  [`shop.${DOOR}`, DOOR, true, 'a subdomain page, the door on the domain'],
  [DOOR, `shop.${DOOR}`, true, 'the page on the domain, the door on a subdomain'],
  [`shop.${DOOR}`, `www.${DOOR}`, true, 'www. on the door side is the domain'],
  [`www.${DOOR}`, `shop.${DOOR}`, true, 'www. on the page side is the domain'],
  ['SHOP.ZQ-ALPHA.INVALID.', DOOR, true, 'case and a trailing dot aside'],
  [`shop.${DOOR}`, 'ZQ-ALPHA.INVALID.', true, 'the door host in capitals with a trailing dot'],
  ['m.zq-alpha.co.uk', 'zq-alpha.co.uk', true, 'a two-label suffix both rules know'],
  [`a.b.${DOOR}`, DOOR, true, 'a deeper subdomain, the door on the domain'],
  [`a.${DOOR}`, `b.${DOOR}`, false, 'two subdomains'],
  [`a.b.${DOOR}`, `c.${DOOR}`, false, 'two subdomains, one deeper'],
  ['zqb.pages.dev', 'zqa.pages.dev', false, 'two tenants of a shared host the suffix lists do not know (read as pages.dev)'],
  ['zqb.blogspot.com', 'zqa.blogspot.com', false, 'two blogspot.com tenants (read as blogspot.com)'],
  ['zqb.github.io', 'zqa.github.io', false, 'two github.io tenants (domain_unread)'],
  ['zqb.co.uk', 'zqa.co.uk', false, 'two domains under a known suffix'],
  ['zq-alpha.myshopify.com', DOOR, false, 'a myshopify name'],
  ['b.zqa.myshopify.com', 'zqa.myshopify.com', false, 'a name under a myshopify store name'],
  ['shop.app', DOOR, false, 'Shopify\'s own host'],
  ['checkout.shopify.com', DOOR, false, 'Shopify\'s own host'],
  ['zq-other.invalid', DOOR, false, 'another domain'],
  [`shop.${DOOR}.zq-other.invalid`, DOOR, false, 'the domain inside another one'],
  ['zq-alpha.local', 'shop.zq-alpha.local', false, 'an internal name (domain_unread)'],
  ['', DOOR, false, 'no host'],
  [undefined, DOOR, false, 'not a string'],
  [`shop.${DOOR}`, undefined, false, 'no door host'],
]) {
  test(`pageOnDoorDomain(${JSON.stringify(link)}, ${JSON.stringify(door)}) is ${want}: ${why}`, () => {
    assert.equal(pageOnDoorDomain(link, door), want);
  });
}

test('pageOnDoorDomain passes only pairs linkHostRelation reads as same_domain', () => {
  for (const [link, door] of [[`shop.${DOOR}`, DOOR], [DOOR, `shop.${DOOR}`]]) assert.equal(linkHostRelation(link, door), 'same_domain');
  // The shared-host gap the second condition closes: the relation alone reads these tenants as one domain.
  assert.equal(linkHostRelation('zqb.pages.dev', 'zqa.pages.dev'), 'same_domain');
  assert.equal(linkHostRelation('zqb.blogspot.com', 'zqa.blogspot.com'), 'same_domain');
});
