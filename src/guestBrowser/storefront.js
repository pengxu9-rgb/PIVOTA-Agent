'use strict';

// Runs in the isolated renderer or in the partner's browser environment. No card,
// merchant login, contact, OAuth, MCP, gateway or order-submission capability.
const crypto = require('node:crypto');
const https = require('node:https');
const { DECLARED_USER_AGENT } = require('../services/declaredUserAgent');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function check(condition) {
  if (!condition) throw new Error('guest_browser_refused');
}
const PORTABLE = 'browserlink';
const PARTNER = 'browsersession';
const OPAQUE = /^\/checkouts?(?:\/|\?(?:session|key|token)=)[A-Za-z0-9_-]{12,256}$/;
const CHECKOUT = path => /^\/checkout\/?$/.test(path) || OPAQUE.test(path);
const ADD = /^\/(?:api\/)?(?:cart|basket)\/(?:add|add-item|add-to-cart)(?:\.js|\.json|\/)?$/;
const BLOCK = /\/(?:cart|basket|checkouts?|orders?|admin|api|account|login|logout|wp|payment|pay|internal|add-to-cart)(?:[-_./]|$)/i;

function validate(input, write) {
  const { host, path, variant, strategy } = input;
  check([PORTABLE, PARTNER].includes(strategy) && typeof host === 'string' && host.length <= 253
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
    && typeof path === 'string' && path.length <= 200 && !BLOCK.test(path)
    && /^\/(?:[a-zA-Z0-9_-]+\/){0,4}[a-zA-Z0-9_-]+(?:\.html)?\/?$/.test(path)
    && (/\/(?:p|item|shop|store|products?)\/[a-zA-Z0-9_-]+/.test(path)
      || /(?:\.html|\/[^/]+\/p)\/?$/.test(path) || /^\/[a-z0-9]+(?:-[a-z0-9]+)+\/?$/.test(path))
    && typeof variant === 'string' && /^[1-9][0-9]{0,19}$/.test(variant));
  if (write) {
    check(Number.isSafeInteger(input.unit) && input.unit > 0 && input.unit < 1e10
      && /^[a-f0-9]{64}$/.test(input.binding) && input.store.startsWith(strategy + '.'));
  }
}

function validAdd(request, url, variant) {
  const bytes = request.postDataBuffer();
  check(!bytes || bytes.length <= 4096);
  const type = (request.headers()['content-type'] || '').split(';')[0];
  let entries;
  if (request.method() === 'GET') {
    check(!bytes);
    entries = [...url.searchParams];
  } else {
    check(request.method() === 'POST' && !url.search && bytes);
    if (type === 'application/json') {
      const raw = bytes.toString('utf8');
      const body = JSON.parse(raw);
      // Accept a flat JSON body only. Avoid duplicate, escaped or nested keys.
      check(JSON.stringify(body) === raw && body && !Array.isArray(body));
      entries = Object.entries(body);
    } else {
      check(type === 'application/x-www-form-urlencoded');
      entries = [...new URLSearchParams(bytes.toString('utf8'))];
    }
  }
  let ids = 0, counts = 0;
  check(new Set(entries.map(([key]) => key)).size === entries.length);
  for (const [key, value] of entries) {
    check(typeof value === 'string' || Number.isSafeInteger(value));
    if (['id', 'product_id', 'variant_id', 'variantId', 'sku', 'add-to-cart'].includes(key)) {
      check(String(value) === variant);
      ids++;
    } else if (['qty', 'quantity'].includes(key)) {
      check(String(value) === '1');
      counts++;
    } else {
      check(request.method() === 'POST' && ['csrf_token', 'form_key', '_token', 'authenticity_token'].includes(key)
        && /^[A-Za-z0-9+/_.=-]{1,512}$/.test(value));
    }
  }
  check(ids === 1 && counts <= 1);
}

// No environment proxy, automatic redirect, decompression or DNS fallback.
// Each accepted resource is fetched using exactly the backend's pinned address.
function pinnedOptions(method, input, headers) {
  const options = {
    method, servername: input.host, agent: false,
    lookup: (_host, _opts, cb) => cb(null, input.pins[0], 4), family: 4,
    headers: { 'user-agent': DECLARED_USER_AGENT, 'accept-encoding': 'identity', 'cache-control': 'no-cache' },
  };
  for (const key of ['accept', 'cookie', 'content-type', 'x-csrf-token', 'x-requested-with']) {
    if (headers[key]) options.headers[key] = headers[key];
  }
  if (method === 'POST') options.headers.origin = 'https://' + input.host;
  return options;
}

// `transport` exists for tests only: production always takes the literal https.request below
// (the outbound tripwire in tests/door_relay_wiring counts it).
function fetchPinned(request, input, headers, transport = null) {
  return new Promise((resolve, reject) => {
    const options = pinnedOptions(request.method(), input, headers);
    const onResponse = res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', part => {
        size += part.length;
        if (size > 2 * 1024 * 1024) res.destroy(new Error('too_large'));
        else chunks.push(part);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    };
    const req = transport ? transport(request.url(), options, onResponse) : https.request(request.url(), options, onResponse);
    req.setTimeout(2000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(request.postDataBuffer() || undefined);
  });
}

function controlledNetwork(page, input, entry, fetchResource) {
  const origin = 'https://' + input.host;
  const state = { armed: false, added: false, count: 0, bytes: 0, refused: false, observed: null };
  const handler = async route => {
    try {
      const request = route.request();
      const url = new URL(request.url());
      const target = url.pathname + url.search;
      const type = request.resourceType();
      const read = request.method() === 'GET';
      // Ignore unrelated passive assets and third-party telemetry without
      // giving them network access. Keep scripts, documents and writes strict.
      if (read && ['font', 'image', 'media'].includes(type)) return await route.abort();
      check(!state.refused && ++state.count <= 90 && url.origin === origin && !url.username && !url.password
        && request.frame() === page.mainFrame() && !request.redirectedFrom());
      const product = read && type === 'document' && target === entry && !state.observed;
      const asset = read && ['script', 'stylesheet'].includes(type) && !BLOCK.test(url.pathname)
        && /^\/[a-zA-Z0-9_./-]+\.(?:m?js|css)(?:\?[a-z0-9_=.\-&]+)?$/i.test(target);
      const productApi = read && ['xhr', 'fetch'].includes(type)
        && /^\/(?:api\/)?(?:products?|items?)\/[a-zA-Z0-9_-]+(?:\.json)?$/.test(target);
      const cartRead = state.added && read && (CHECKOUT(target) || /^\/(?:api\/)?(?:basket|cart)(?:\.js|\.json|\/)?$/.test(target));
      const add = !state.added && state.armed && ADD.test(url.pathname) && ['document', 'fetch', 'xhr'].includes(type);
      check(product || asset || productApi || cartRead || add);
      if (add) {
        validAdd(request, url, input.variant);
        state.added = true;
      }
      const reply = await fetchResource(request, input, await request.allHeaders());
      const h = reply.headers;
      const date = Date.parse(h.date);
      state.bytes += reply.body.length;
      check(state.bytes <= 6 * 1024 * 1024 && (!h['content-encoding'] || h['content-encoding'] === 'identity')
        && (asset || ((!h.age || h.age === '0') && Date.now() - date < 15000 && date - Date.now() <= 2000)));
      if (product) state.observed = Math.floor(date / 1000);
      const out = {};
      for (const k of ['content-type', 'content-security-policy', 'x-content-type-options', 'set-cookie']) {
        if (h[k]) out[k] = Array.isArray(h[k]) ? h[k].join('\n') : h[k];
      }
      if ([302, 303].includes(reply.status)) {
        // Never let the browser follow a redirect outside the interception boundary.
        check((cartRead || add) && type === 'document' && h.location);
        const dest = new URL(h.location, origin);
        const next = dest.pathname + dest.search;
        check(dest.origin === origin && !dest.hash && !dest.username && !dest.password
          && (CHECKOUT(next) || /^\/(?:cart|basket)\/?$/.test(next)));
        state.next = next;
        return await route.fulfill({ status: 200, headers: { ...out, 'content-type': 'text/html' }, body: '<html></html>' });
      }
      check([200, 201, 204].includes(reply.status) && (type !== 'document' || /^text\/html\b/i.test(h['content-type'])));
      await route.fulfill({ status: reply.status, headers: out, body: reply.body });
    } catch {
      state.refused = true;
      await route.abort().catch(() => {});
    }
  };
  return { state, handler };
}

async function guard(page, state) {
  check(!state.refused && state.observed && page.context().pages().length === 1);
  check(!await page.locator('input[type=password],iframe,base,meta[http-equiv="refresh" i],[data-sitekey],.g-recaptcha,#challenge-form').count());
  check(!await page.getByText(/verify you are human|sign in to checkout|access denied|just a moment\.\.\./i).count());
}

function money(price) {
  check(/^\d{1,8}(?:\.\d{1,2})?$/.test(String(price)));
  const [whole, cents = ''] = String(price).split('.');
  return Number(whole) * 100 + Number(cents.padEnd(2, '0'));
}

async function product(page, state, input) {
  const button = page.getByRole('button', { name: /^add to (?:cart|bag|basket)$/i });
  await button.first().waitFor({ state: 'visible', timeout: 1300 });
  await guard(page, state);
  const url = 'https://' + input.host + input.path;
  check(page.url() === url && await button.count() === 1 && await button.isEnabled()
    && await page.locator('link[rel=canonical]').getAttribute('href', { timeout: 200 }) === url
    && !await page.locator('select:visible,input[type=radio]:visible,input[type=checkbox]:visible').count());
  const docs = (await page.locator('script[type="application/ld+json"]').allTextContents())
    .map(t => JSON.parse(t)).filter(d => d?.['@type'] === 'Product');
  let name, brand, unit;
  if (docs.length) {
    check(docs.length === 1);
    const p = docs[0];
    const offer = Array.isArray(p.offers) && p.offers.length === 1 ? p.offers[0] : p.offers;
    check(['https://schema.org', 'https://schema.org/'].includes(p['@context']) && p.sku === input.variant
      && !p.hasVariant && !p.isVariantOf && (!('url' in p) || p.url === url)
      && offer['@type'] === 'Offer' && !('eligibleQuantity' in offer)
      && (!('sku' in offer) || offer.sku === p.sku) && (!('url' in offer) || offer.url === url)
      && offer.availability === 'https://schema.org/InStock' && offer.priceCurrency === 'USD'
      && !('priceSpecification' in offer));
    if ('acceptedPaymentMethod' in offer) {
      check([].concat(offer.acceptedPaymentMethod).some(v =>
        /^(creditcard|debitcard|paymentcard|visa|mastercard|americanexpress|discover)$/i.test(String(v?.['@id'] || v?.['@type'] || v).split(/[/#]/).pop())));
    }
    name = p.name;
    brand = p.brand?.name;
    unit = money(offer.price);
  } else {
    // Hydrated product microdata. No price or variant guesses from prose.
    const root = page.locator('[itemtype="https://schema.org/Product"]');
    const field = async key => {
      const loc = root.locator('[itemprop="' + key + '"]');
      check(await loc.count() === 1);
      return await loc.getAttribute('content') || await loc.getAttribute('href') || (await loc.innerText()).trim();
    };
    check(await root.count() === 1 && await field('sku') === input.variant && await field('priceCurrency') === 'USD'
      && await field('availability') === 'https://schema.org/InStock'
      && !await root.locator('[itemprop=acceptedPaymentMethod],[itemprop=hasVariant],[itemprop=isVariantOf]').count());
    name = await field('name');
    brand = await field('brand');
    unit = money(await field('price'));
  }
  check([name, brand].every(v => typeof v === 'string' && v.trim() && v.length <= 255) && unit > 0);
  const id = await button.getAttribute('data-variant-id');
  check(id === null || id === input.variant);
  const control = hash(JSON.stringify([await button.getAttribute('name'), id,
    await button.getAttribute('type'), await button.getAttribute('formaction')]));
  const proof = { name, brand, unit, control, variant: input.variant, currency: 'USD', quantity: 1, observed: state.observed };
  const store = input.strategy + '.' + hash(JSON.stringify([input.strategy, input.host, input.path, input.variant,
    input.variant, name, brand, control]));
  return { proof, store, button };
}

async function checkout(page, state, input) {
  await page.locator('script#cart-data[type="application/json"],script#cart[type="application/json"],[data-cart-line]')
    .first().waitFor({ state: 'attached', timeout: 950 });
  await guard(page, state);
  const origin = 'https://' + input.host;
  check(page.url().startsWith(origin + '/') && CHECKOUT(page.url().slice(origin.length)));
  const json = await page.locator('script#cart-data[type="application/json"],script#cart[type="application/json"]').allTextContents();
  const lines = page.locator('[data-cart-line]');
  if (json.length) {
    check(json.length === 1 && !await lines.count());
    const cart = JSON.parse(json[0]);
    const line = cart.items[0];
    check(cart.items.length === 1 && cart.item_count === 1 && cart.currency === 'USD'
      && cart.items_subtotal_price === input.unit && line.quantity === 1 && line.final_price === input.unit
      && String(line.variant_id) === input.variant && (!('sku' in line) || String(line.sku) === input.variant));
  } else {
    check(await lines.count() === 1 && await lines.isVisible()
      && await lines.getAttribute('data-variant-id') === input.variant && await lines.getAttribute('data-quantity') === '1'
      && await lines.getAttribute('data-currency') === 'USD' && await lines.getAttribute('data-unit-minor') === String(input.unit));
  }
  check(!state.refused && page.url().startsWith(origin + '/') && CHECKOUT(page.url().slice(origin.length)));
  return page.url();
}

module.exports = { hash, check, validate, PARTNER, PORTABLE, OPAQUE, CHECKOUT, BLOCK, controlledNetwork, fetchPinned, pinnedOptions, product, checkout };
