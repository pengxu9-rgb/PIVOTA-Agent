'use strict';

// Runs in the isolated renderer or in the partner's browser environment. No card,
// merchant login, contact, OAuth, MCP, gateway or order-submission capability.
const crypto = require('node:crypto');
const controls = require('./controls');
const https = require('node:https');
const { DECLARED_USER_AGENT } = require('../services/declaredUserAgent');
const { isStorefrontSelection, isStorefrontPath, isSharedProductPage, SHOPIFY_PATH, RESERVED: BLOCK } = require('../services/storefrontProduct');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function check(condition) {
  if (!condition) throw new Error('guest_browser_refused');
}
const PORTABLE = 'browserlink';
const PARTNER = 'browsersession';
const OPAQUE = /^\/checkouts?(?:\/|\?(?:session|key|token)=)[A-Za-z0-9_-]{12,256}$/;
const CHECKOUT = path => /^\/checkout\/?$/.test(path) || OPAQUE.test(path);
const ADD = /^\/(?:api\/)?(?:cart|basket)\/(?:add|add-item|add-to-cart)(?:\.js|\.json|\/)?$/;

function validate(input, write, discovery = false) {
  const { host, path, variant, strategy } = input;
  check([PORTABLE, PARTNER].includes(strategy) && typeof host === 'string' && host.length <= 253
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
    && isStorefrontPath(path) && (discovery
      ? !write && !Object.hasOwn(input, 'variant') && (!SHOPIFY_PATH.test(path) || isSharedProductPage(path))
      : isStorefrontSelection(path, variant)));
  if (write) {
    check(Number.isSafeInteger(input.unit) && input.unit > 0 && input.unit < 1e10
      && typeof input.binding === 'string' && /^[a-f0-9]{64}$/.test(input.binding)
      && typeof input.store === 'string' && input.store.startsWith(strategy + '.')
      && /^[a-f0-9]{64}$/.test(input.store.slice(strategy.length + 1)));
  }
}

function validAdd(request, url, variant, binding) {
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
  if (controls.boundRoute(url.pathname, binding) && binding.kind !== 'bigcartel') {
    check(request.method() === 'POST' && (type === 'application/x-www-form-urlencoded'
      || (['square', 'wix'].includes(binding.kind) && type === 'application/json')));
    controls.checkBoundPost(binding, entries);
    return;
  }
  if (url.pathname === '/cart') {
    // Only the explicit Big Cartel add envelope. No cart edits, checkout or submit switches.
    check(request.method() === 'POST' && type === 'application/x-www-form-urlencoded');
    const fields = new Map(entries);
    if (binding) check(binding.kind === 'bigcartel' && binding.id === variant
      && binding.quantity === fields.has('cart[add][quantity]'));
    check(fields.get('cart[add][id]') === variant && entries.every(([key, value]) =>
      key === 'cart[add][id]' || (key === 'cart[add][quantity]' && value === '1')
      || (key === 'utf8' && value === '✓') || (key === 'submit' && value === '')));
    return;
  }
  for (const [key, value] of entries) {
    check(typeof value === 'string' || Number.isSafeInteger(value));
    if (['id', 'product_id', 'productId', 'variant_id', 'variantId', 'sku', 'add-to-cart'].includes(key)) {
      check(sameId(value, variant));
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
    headers: { 'user-agent': DECLARED_USER_AGENT, 'accept-encoding': 'identity', 'cache-control': 'no-cache, max-age=0' },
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
      const add = !state.added && state.armed && ['document', 'fetch', 'xhr'].includes(type)
        && (state.binding ? controls.boundRoute(url.pathname, state.binding)
          : ADD.test(url.pathname) || (url.pathname === '/cart' && request.method() === 'POST'));
      check(product || asset || productApi || cartRead || add);
      if (add) {
        validAdd(request, url, input.variant, state.binding);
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
  check(!await page.locator('input[type=password],iframe,base:not([href=""]),base[target],meta[http-equiv="refresh" i],[data-sitekey],.g-recaptcha,#challenge-form').count());
  check(!await page.getByText(/verify you are human|sign in to checkout|access denied|just a moment\.\.\./i).count());
}

function money(price) {
  check((typeof price === 'string' || typeof price === 'number') && /^\d{1,8}(?:\.\d{1,2}0{0,4})?$/.test(String(price)));
  const [whole, cents = ''] = String(price).split('.');
  return Number(whole) * 100 + Number(cents.slice(0, 2).padEnd(2, '0'));
}

function sameId(value, expected) {
  return value === expected || (Number.isSafeInteger(value) && value > 0 && String(value) === expected);
}

// JSON.parse discards earlier copies of duplicate keys. After parsing, the number of
// surviving object fields must match the number of key separators outside strings.
function readEvidence(text) {
  check(text.length <= 2 * 1024 * 1024);
  let fields = 0;
  const result = JSON.parse(text, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) fields += Object.keys(value).length;
    return value;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') fields--;
  }
  check(fields === 0);
  return result;
}

// Accept a single Product from an array or @graph. Resolve bare references only
// in that same script, never via a network request or by guessing from the URL.
function productDocs(scripts, url) {
  const docs = [];
  const offers = [];
  const fragment = id => typeof id === 'string' && id.startsWith(url + '#') ? id.slice(url.length) : id;
  check(scripts.length <= 128 && scripts.reduce((size, text) => size + text.length, 0) <= 2 * 1024 * 1024);
  for (const script of scripts) {
    const nodes = [];
    function collect(value, context, depth) {
      check(depth <= 4);
      if (Array.isArray(value)) {
        check(value.length <= 128);
        for (const node of value) collect(node, context, depth + 1);
      } else if (value && typeof value === 'object') {
        check(nodes.length < 128);
        const schema = '@context' in value ? value['@context'] : context;
        nodes.push({ value, schema });
        if ('@graph' in value) collect(value['@graph'], schema, depth + 1);
      }
    }
    collect(readEvidence(script), undefined, 0);
    const resolve = ref => {
      if (Array.isArray(ref)) {
        check(ref.length === 1);
        ref = ref[0];
      }
      if (typeof ref?.['@id'] !== 'string' || Object.keys(ref).length !== 1) return ref;
      const key = fragment(ref['@id']);
      check(/^#[A-Za-z0-9_.:-]{1,128}$/.test(key));
      const match = nodes.filter(n => fragment(n.value['@id']) === key);
      check(match.length === 1 && /^https?:\/\/schema\.org\/?$/.test(match[0].schema));
      return match[0].value;
    };
    for (const { value, schema } of nodes) {
      const types = [].concat(value['@type']);
      check(!types.some(t => typeof t === 'string' && ['ProductGroup', 'AggregateOffer', 'CollectionPage',
        'SearchResultsPage', 'ItemList', 'OfferCatalog'].includes(t.split('/').pop())));
      if (types.includes('Offer')) offers.push(value);
      if (!types.includes('Product')) continue;
      check(types.length === 1);
      docs.push({ ...value, '@context': schema, brand: resolve(value.brand), offers: resolve(value.offers) });
    }
  }
  check(!offers.length || (offers.length === 1 && docs.length === 1 && docs[0].offers === offers[0]));
  return docs;
}

// On a JS shell the button can arrive before the structured product. Only
// wait for missing evidence, never retry a partial or contradictory proof.
// The runner enforces its original deadline throughout this local DOM wait.
async function waitForReadEvidence(page, state, input) {
  const url = 'https://' + input.host + input.path;
  const evidence = page.locator('script[type="application/ld+json"],[itemtype="https://schema.org/Product"],#super-product-table');
  if (await evidence.count()) return;
  await guard(page, state);
  const canonical = page.locator('link[rel~="canonical" i]');
  const links = await canonical.count();
  check(page.url() === url && (!links || (links === 1
    && [url, input.path].includes(await canonical.getAttribute('href')))));
  const advertised = page.locator('meta[property="og:url"]');
  if (await advertised.count()) check(await advertised.getAttribute('content') === url);
  check(!await page.locator('[itemprop],[itemscope],meta[property^="product:"],'
    + 'select,input[type=radio],input[type=checkbox],[role=radio],[role=listbox],[data-subscription]').count());
  await evidence.first().waitFor({ state: 'attached', timeout: 750 });
  check(!state.refused && !state.armed && !state.added && page.url() === url);
}

// Discovery only extracts a candidate for a separate exact inspection. Never
// select an option, arm a cart control or hand back a price from this read.
async function discover(page, state, input) {
  const url = 'https://' + input.host + input.path;
  await page.getByRole('button', { name: /^add to (?:cart|bag|basket)$/i }).first()
    .waitFor({ state: 'visible', timeout: 1300 });
  await guard(page, state);
  const canonical = page.locator('link[rel~="canonical" i]');
  check(page.url() === url && await canonical.count() === 1
    && [url, input.path].includes(await canonical.getAttribute('href')));
  check(!await page.locator('select,input[type=radio],input[type=checkbox],[role=radio],[role=listbox],'
    + '[itemprop=hasVariant],[itemprop=isVariantOf],[data-subscription]').count());
  const docs = productDocs(await page.locator('script[type="application/ld+json"]').allTextContents(), url);
  const micro = page.locator('[itemtype="https://schema.org/Product"]');
  let sku;
  if (docs.length) {
    check(docs.length === 1 && !await micro.count());
    const p = docs[0];
    check(!('hasVariant' in p || 'isVariantOf' in p || 'variesBy' in p) && p.offers?.['@type'] === 'Offer');
    sku = p.offers.sku ?? p.sku;
  } else {
    const field = micro.locator('[itemprop="sku"]');
    check(await micro.count() === 1 && await field.count() === 1);
    sku = await field.getAttribute('content') || (await field.innerText()).trim();
  }
  const variant = Number.isSafeInteger(sku) && sku > 0 ? String(sku) : sku;
  check(isStorefrontSelection(input.path, variant));
  await product(page, state, { ...input, variant });
  check(page.url() === url && await canonical.count() === 1
    && [url, input.path].includes(await canonical.getAttribute('href')));
  return variant;
}

async function product(page, state, input) {
  let adapter = await controls.magento(page, input, money) || await controls.salesforce(page, input)
    || await controls.wix(page, input) || await controls.cartel(page, input, money);
  const scope = adapter?.root || page;
  const cartel = adapter?.binding.kind === 'bigcartel';
  const button = scope.getByRole('button', { name: cartel
    ? /^(?:\$\d{1,8}(?:\.\d{2})?\s*(?:USD\s*)?)?add to cart$/i : /^add to (?:cart|bag|basket)$/i }).filter({ visible: true });
  await button.first().waitFor({ state: 'visible', timeout: 1300 });
  await guard(page, state);
  const url = 'https://' + input.host + input.path;
  const matches = value => value === url || value === input.path;
  check(page.url() === url && await button.count() === 1 && await button.isEnabled());
  // A late-hydrated Wix control must not fall through to the generic button path.
  if (input.path.startsWith('/product-page/') && await page.locator('[data-hook="product-page"],[data-hook="add-to-cart"]').count()) {
    check(adapter?.binding.kind === 'wix');
  }
  const canonical = page.locator('link[rel~="canonical" i]');
  const hasCanonical = await canonical.count();
  if (hasCanonical) check(hasCanonical === 1 && matches(await canonical.getAttribute('href')));
  const og = async key => {
    const loc = page.locator('meta[property="' + key + '"]');
    return await loc.count() ? loc.getAttribute('content') : null;
  };
  const advertisedUrl = await og('og:url');
  if (advertisedUrl !== null) check(advertisedUrl === url);
  const docs = productDocs(await page.locator('script[type="application/ld+json"]').allTextContents(), url);
  const square = input.path.includes('/shop/p/') && await page.locator('.sqs-add-to-cart-button,article[data-item-id] .product-detail[data-context]').count() > 0;
  if (square) check(hasCanonical && docs.length === 1 && !adapter);
  if (cartel) check(hasCanonical && docs.length === 1 && await button.and(scope.locator('button')).count() === 1);
  if (!hasCanonical) {
    check(docs.length === 1 && await og('og:url') === url && await og('og:type') === 'product'
      && (matches(docs[0].url) || matches(docs[0].offers?.url)));
  }
  let name, brand, unit, selection, cartelDescriptor;
  if (adapter?.item) {
    check(!docs.length && !await page.locator('[itemprop="acceptedPaymentMethod"],[data-subscription]').count());
    ({ name, brand, unit } = adapter.item);
  } else if (docs.length) {
    check(docs.length === 1);
    const p = docs[0];
    let offer = p.offers;
    if (square || offer?.['@type'] === 'AggregateOffer') {
      check(input.path.includes('/shop/p/') && hasCanonical && !adapter);
      const detail = page.locator('article[data-item-id] .product-detail[data-context]');
      const item = readEvidence(await detail.getAttribute('data-context')).product;
      check(typeof item.id === 'string' && item.id && item.id === await page.locator('article[data-item-id]').getAttribute('data-item-id')
        && p.name.split(' — ')[0] === item.title);
      const row = controls.squareOffer(item, offer, input, money);
      const aggregate = offer['@type'] === 'AggregateOffer';
      if (aggregate) {
        // Only the already selected exact option is eligible. Inspection never clicks a picker.
        check(await button.getAttribute('data-variant-id') === row.id);
        check(await button.and(detail.locator('button[data-variant-id]')).count() === 1);
      } else {
        const qty = detail.locator('input[name="quantity-input"]');
        check(await button.and(detail.locator('button.sqs-add-to-cart-button')).count() === 1
          && await qty.isVisible() && await qty.isEnabled() && await qty.inputValue() === '1'
          && !await detail.locator('select,[role=combobox],[role=radio],[role=listbox]').count());
      }
      selection = row.id;
      adapter = { binding: await controls.cartBinding(detail, button, 'square', selection, input) };
      if (aggregate) offer = { '@type': 'Offer', price: row.price.value, priceCurrency: 'USD', sku: row.sku, availability: 'InStock' };
    }
    if (cartel) {
      cartelDescriptor = adapter.descriptor(p, offer, url);
      const shown = /^\$(\d+(?:\.\d{2})?)/.exec((await button.innerText()).trim());
      if (shown) check(money(shown[1]) === money(offer.price));
    }
    check(typeof p['@context'] === 'string' && /^https?:\/\/schema\.org\/?$/.test(p['@context'])
      && offer && typeof offer === 'object'
      && ('sku' in p || 'sku' in offer) && (cartelDescriptor || !('sku' in p) || sameId(p.sku, input.variant))
      && !p.hasVariant && !p.isVariantOf && (!('url' in p) || matches(p.url))
      && offer['@type'] === 'Offer' && !('offers' in offer || 'lowPrice' in offer || 'highPrice' in offer)
      && !['eligibleQuantity', 'referenceQuantity', 'priceType', 'billingDuration', 'billingIncrement',
        'unitCode', 'minPrice', 'maxPrice'].some(key => key in offer)
      && (!('availability' in p) || ['https://schema.org/InStock', 'http://schema.org/InStock', 'InStock'].includes(p.availability))
      && (!('sku' in offer) || sameId(offer.sku, input.variant)) && (!('url' in offer) || matches(offer.url))
      && ['https://schema.org/InStock', 'http://schema.org/InStock', 'InStock'].includes(offer.availability)
      && offer.priceCurrency === 'USD'
      && !('priceSpecification' in offer));
    for (const node of [p, offer]) {
      if (state.readOnly && '@id' in node) {
        const id = node['@id'];
        check(typeof id === 'string' && (matches(id) || [url, input.path, ''].some(prefix =>
          id.startsWith(prefix) && /^#[A-Za-z0-9_.:-]{1,128}$/.test(id.slice(prefix.length)))));
      }
      if ('acceptedPaymentMethod' in node) {
        check([].concat(node.acceptedPaymentMethod).some(v =>
          /^(creditcard|debitcard|paymentcard|visa|mastercard|americanexpress|discover)$/i.test(String(v?.['@id'] || v?.['@type'] || v).split(/[/#]/).pop())));
      }
    }
    name = p.name;
    brand = typeof p.brand === 'string' ? p.brand : p.brand?.name;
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
  for (const key of ['product:brand', 'og:brand']) {
    const value = await og(key);
    if (value !== null) {
      check(value.trim() && (!brand || value.trim() === brand.trim()));
      brand ||= value.trim();
    }
  }
  check([name, brand].every(v => typeof v === 'string' && v.trim() && v.length <= 255) && unit > 0);
  if (state.readOnly) {
    // A rendered price is usable only if the page's other explicit signals
    // agree. A sale amount, when present, supersedes the list price.
    const sale = await og('product:sale_price:amount');
    const amount = sale ?? await og('product:price:amount');
    for (const key of ['product:price:currency', 'product:sale_price:currency']) {
      const code = await og(key);
      check(code === null || code === 'USD');
    }
    if (amount !== null) check(money(amount) === unit);
    for (const key of ['product:availability', 'og:availability']) {
      const status = await og(key);
      check(status === null || /^(?:https?:\/\/schema\.org\/)?in ?stock$/i.test(status.trim()));
    }
    check(page.url() === url && !state.refused && !state.armed && !state.added);
  }
  check(!await scope.locator('select:visible,input[type=radio]:visible,input[type=checkbox]:visible').count());
  const id = await button.getAttribute('data-variant-id');
  const pid = await button.getAttribute('data-pid');
  check((id === null || id === (selection || input.variant)) && (pid === null || pid === input.variant));
  const descriptor = [await button.getAttribute('name'), id, await button.getAttribute('type'), await button.getAttribute('formaction')];
  if (adapter) {
    check(!descriptor[3]);
    if (adapter.binding.kind === 'wix') check(await button.getAttribute('data-hook') === 'add-to-cart');
    state.binding = adapter.binding;
    descriptor.push(adapter.binding);
  }
  const control = hash(JSON.stringify(cartelDescriptor || descriptor));
  const proof = { name, brand, unit, control, variant: input.variant, currency: 'USD', quantity: 1, observed: state.observed };
  const store = input.strategy + '.' + hash(JSON.stringify([input.strategy, input.host, input.path, input.variant,
    input.variant, name, brand, control]));
  return { proof, store, button, quantityControl: adapter?.control };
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
    const cart = readEvidence(json[0]);
    const line = cart.items[0];
    const identifiers = ['variant_id', 'variantId', 'sku'].filter(key => key in line);
    check(Array.isArray(cart.items) && cart.items.length === 1 && cart.item_count === 1 && cart.currency === 'USD'
      && cart.items_subtotal_price === input.unit && line.quantity === 1 && line.final_price === input.unit
      && identifiers.length > 0 && identifiers.every(key => sameId(line[key], input.variant)));
  } else {
    check(await lines.count() === 1 && await lines.isVisible()
      && await lines.getAttribute('data-variant-id') === input.variant && await lines.getAttribute('data-quantity') === '1'
      && await lines.getAttribute('data-currency') === 'USD' && await lines.getAttribute('data-unit-minor') === String(input.unit));
  }
  check(!state.refused && page.url().startsWith(origin + '/') && CHECKOUT(page.url().slice(origin.length)));
  return page.url();
}

module.exports = { hash, check, validate, PARTNER, PORTABLE, OPAQUE, CHECKOUT, BLOCK, controlledNetwork, fetchPinned,
  pinnedOptions, waitForReadEvidence, discover, product, checkout };
