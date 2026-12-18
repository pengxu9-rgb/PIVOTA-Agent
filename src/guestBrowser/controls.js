'use strict';

// Select only a control corroborated by the same product's own scope. A mapped
// internal ID may authorize one add, never substitute for the SKU on checkout.
const exact = condition => { if (!condition) throw new Error('guest_browser_refused'); };
const nativeId = value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function magentoPath(action, input, parent) {
  const origin = 'https://' + input.host;
  const path = action.startsWith(origin + '/') ? action.slice(origin.length) : action;
  const match = /^\/checkout\/cart\/add\/(?:uenc\/([A-Za-z0-9_~,=-]{1,2048})\/)?(?:product\/([1-9][0-9]{0,19})\/)?$/.exec(path);
  exact(match && (!match[2] || match[2] === parent));
  if (match[1]) {
    const encoded = Buffer.from(origin + input.path).toString('base64');
    const safe = encoded.replaceAll('+', '-').replaceAll('/', '_');
    exact([encoded, safe.replaceAll('=', ','), safe.replaceAll('=', '~')].includes(match[1]));
  }
  return path;
}

const demandware = /^\/on\/demandware\.store\/Sites-[a-zA-Z0-9_-]+-Site\/en_US\/Cart-AddProduct$/;
function boundRoute(path, binding) {
  return !!binding && ['magento', 'sfcc', 'square', 'wix', 'bigcartel'].includes(binding.kind) && binding.path === path;
}

function checkBoundPost(binding, entries) {
  const data = new Map(entries);
  exact(data.size === entries.length);
  if (binding.kind === 'square' || binding.kind === 'wix') {
    // Restrict these controls to the existing same-origin single-item cart contract.
    const field = binding.kind === 'square' ? 'variantId' : 'sku';
    exact(binding.path === '/api/cart/add' && data.size === 2 && data.get(field) === binding.id
      && [1, '1'].includes(data.get('quantity')));
    return;
  }
  if (binding.kind === 'sfcc') {
    exact(demandware.test(binding.path) && data.get('pid') === binding.id && data.get('quantity') === '1');
    for (const [key, value] of data) {
      exact(['pid', 'quantity'].includes(key) || (key === 'options' && value === '[]'));
    }
    return;
  }
  exact(binding.kind === 'magento' && data.get('product') === binding.id
    && /^[A-Za-z0-9_-]{8,128}$/.test(data.get('form_key') || ''));
  for (const [key, value] of data) {
    if (['product', 'form_key'].includes(key)) continue;
    if (['related_product', 'selected_configurable_option', 'item'].includes(key)) exact(value === '');
    else if (key === 'qty' && !binding.child) exact(value === '1');
    else if (binding.child && /^super_group\[[1-9][0-9]{0,19}\]$/.test(key)) {
      exact(value === (key === 'super_group[' + binding.child + ']' ? '1' : '0'));
    } else exact(false);
  }
  if (binding.child) exact(data.get('super_group[' + binding.child + ']') === '1');
  else exact(data.get('qty') === '1');
}

async function magento(page, input, money) {
  const root = page.locator('form#product_addtocart_form');
  if (!await root.count()) return null;
  exact(await root.count() === 1);
  const parent = await root.locator('input[type=hidden][name=product]').getAttribute('value');
  exact(nativeId(parent));
  const action = await root.getAttribute('action');
  exact(action && (await root.getAttribute('method'))?.toLowerCase() === 'post');
  const path = magentoPath(action, input, parent);
  const binding = { kind: 'magento', path, id: parent };
  const table = root.locator('table#super-product-table');
  if (!await table.count()) {
    exact(await root.getAttribute('data-product-sku') === input.variant);
    return { root, binding };
  }
  exact(await table.count() === 1 && await page.locator('meta[property="product:price:currency"]').getAttribute('content') === 'USD');
  const rows = table.locator('tr').filter({ has: page.locator('.product-sku') });
  const n = await rows.count();
  exact(n && n <= 100);
  const seen = new Set();
  let item, control;
  for (let i = 0; i < n; i++) {
    const row = rows.nth(i);
    const sku = (await row.locator('.product-sku').innerText()).replace(/^SKU:\s*/, '').trim();
    const qty = row.locator('input[name^="super_group["]');
    const id = /^super_group\[([1-9][0-9]{0,19})\]$/.exec(await qty.getAttribute('name'))?.[1];
    exact(id && !seen.has(id) && await qty.inputValue() === '0');
    seen.add(id);
    if (sku !== input.variant) continue;
    exact(!item && await row.isVisible() && await qty.isEditable() && await row.locator('.stock.available').isVisible()
      && !await row.locator('.unavailable,.out-of-stock,[data-recurring]').count());
    const current = row.locator('[id="product-price-' + id + '"]');
    exact(await current.isVisible() && await row.locator('[id^="product-price-"]').count() === 1
      && !await row.locator('.price-from, .price-to, .special-price, .tier-prices').count());
    const amount = /^\$\s*(\d{1,8}(?:\.\d{2})?)$/.exec((await current.innerText()).trim());
    exact(amount);
    const name = (await row.locator('.product-item-name').innerText()).trim();
    const brand = await page.locator('meta[property="product:brand"]').getAttribute('content');
    item = { name, brand, unit: money(amount[1]) };
    binding.child = id;
    control = qty;
  }
  exact(item && control);
  return { root, binding, item, control };
}

function squareOffer(item, offer, input, money) {
  const aggregate = offer['@type'] === 'AggregateOffer';
  exact(item && item.fullUrl === input.path && item.soldOut === false && item.onSale === false
    && typeof item.title === 'string' && item.title.trim() && Array.isArray(item.variants)
    && !('paymentMethodTypes' in item) && offer.priceCurrency === 'USD' && offer.availability === 'InStock');
  if (aggregate) {
    exact(item.variants.length > 1 && item.variants.length <= 100 && offer.offerCount === item.variants.length
      && Object.keys(offer).every(k => ['@type', '@context', 'lowPrice', 'highPrice', 'availability', 'offerCount', 'priceCurrency'].includes(k)));
  } else {
    // A single option may have descriptive attributes even when there is no picker.
    // Never choose the first in-stock variant on a page with actual choices.
    exact(offer['@type'] === 'Offer' && offer.sku === input.variant && item.variants.length === 1
      && Array.isArray(item.userDefinedVariantOptions) && !item.userDefinedVariantOptions.length
      && item.price.currency === 'USD' && Object.keys(item.price).length === 2
      && money(item.price.value) === money(offer.price));
  }
  const prices = [], ids = new Set();
  let selected;
  for (const row of item.variants) {
    exact(token(row.id) && token(row.sku) && row.id !== row.sku && !ids.has(row.id) && !ids.has(row.sku)
      && Object.keys(row).every(k => ['id', 'sku', 'price', 'qtyInStock', 'soldOut', 'unlimited', 'scarce', 'mainImage', 'attributes'].includes(k))
      && row.price.currency === 'USD' && Object.keys(row.price).length === 2);
    ids.add(row.id);
    ids.add(row.sku);
    const unit = money(row.price.value);
    exact(unit > 0);
    prices.push(unit);
    if (row.sku === input.variant) {
      exact(row.soldOut === false && (row.unlimited === true || (Number.isSafeInteger(row.qtyInStock) && row.qtyInStock > 0)));
      selected = row;
    }
  }
  exact(selected);
  if (aggregate) exact(money(offer.lowPrice) === Math.min(...prices) && money(offer.highPrice) === Math.max(...prices));
  else exact(money(offer.price) === prices[0] && (!('firstInStockVariant' in item)
    || JSON.stringify(item.firstInStockVariant) === JSON.stringify(selected)));
  return selected;
}

async function salesforce(page, input) {
  const scope = page.locator('.product-detail[data-pid]');
  if (await scope.count() !== 1) return null;
  const actions = await scope.locator('input.add-to-cart-url[type=hidden]').evaluateAll(nodes => nodes.map(node => node.value));
  if (!actions.length) return null;
  const origin = 'https://' + input.host;
  const path = actions[0].startsWith(origin + '/') ? actions[0].slice(origin.length) : actions[0];
  exact(actions.every(action => action === actions[0]) && demandware.test(path));
  exact(await scope.getAttribute('data-pid') === input.variant);
  return { root: scope, binding: { kind: 'sfcc', path, id: input.variant } };
}

// A visible button alone cannot establish a native platform API. Require the
// rendered page itself to supply the same-origin POST and both exact fields.
async function cartBinding(root, button, kind, id, input) {
  const form = root.locator('form').filter({ has: root.page().locator('button') });
  exact(await form.count() === 1 && await button.and(form.locator('button')).count() === 1);
  const path = '/api/cart/add';
  const action = await form.getAttribute('action');
  exact(action === path || action === 'https://' + input.host + path);
  const field = kind === 'square' ? 'variantId' : 'sku';
  exact(await button.evaluate((el, expected) => {
    const owner = el.closest('form');
    if (!owner || el.form !== owner || el.type !== 'submit' || el.name
        || el.matches('[form],[formtarget],[formmethod],[formaction],[formenctype]')
        || owner.method !== 'post' || owner.enctype !== 'application/x-www-form-urlencoded'
        || owner.hasAttribute('target') || owner.hasAttribute('onsubmit')) return false;
    const fields = [...owner.elements].filter(control => control !== el);
    return fields.length === 2 && fields.every(control => control.tagName === 'INPUT'
      && owner.contains(control) && !control.matches('[form],:disabled'))
      && fields.some(control => control.type === 'hidden' && control.name === expected.field && control.value === expected.id)
      && fields.some(control => ['hidden', 'number', 'text'].includes(control.type)
        && control.name === 'quantity' && control.value === '1');
  }, { field, id }));
  return { kind, id, path };
}

async function wix(page, input) {
  const root = page.locator('[data-hook="product-page"]');
  if (!input.path.startsWith('/product-page/') || !await root.count()) return null;
  const button = root.locator('button[data-hook="add-to-cart"]:visible');
  const counter = root.locator('[data-hook="product-quantity-counter"]');
  exact(await root.count() === 1 && await button.count() === 1 && await counter.count() === 1);
  const options = root.locator('[data-hook="product-options-inputs"]');
  exact(!await options.locator('[role=combobox],[role=radio],[role=listbox],[role=option],[aria-haspopup]').count());
  const inputs = options.locator('input,button,select,textarea,[role=button]');
  // Wix includes the quantity field and its two step buttons inside the options wrapper.
  const allowed = counter.locator('input,button[data-hook="counter-minus-button"],button[data-hook="counter-plus-button"]');
  exact(await inputs.count() === await inputs.and(allowed).count());
  const sku = root.locator('[data-hook="sku"]');
  const quantity = counter.locator('input');
  exact(await sku.isVisible() && (await sku.innerText()).trim() === 'SKU: ' + input.variant
    && await quantity.isVisible() && await quantity.isEnabled() && await quantity.inputValue() === '1'
    && await quantity.evaluate(el => ['text', 'number'].includes(el.type)));
  return { root, binding: await cartBinding(root, button, 'wix', input.variant, input) };
}

// A scripted Big Cartel cart must still have a single explicit same-origin add form.
// A checkout widget is never clicked and cannot authorize an alternate route.
async function cartel(page, input, money) {
  const root = page.locator('form[action="/cart"]');
  if (!await page.locator('meta[name="generator"][content="Big Cartel"]').count()
      || !await root.locator('script').count()) return null;
  exact(nativeId(input.variant) && await root.count() === 1 && !await page.locator('[form]').count());
  const info = await root.evaluate(form => {
    const script = form.querySelector('script');
    const button = form.querySelector('button');
    const qty = form.elements.namedItem('cart[add][quantity]');
    const option = form.elements.namedItem('cart[add][id]');
    const utf8 = form.elements.namedItem('utf8');
    if (form.method !== 'post' || form.enctype !== 'application/x-www-form-urlencoded'
        || form.hasAttribute('target') || form.hasAttribute('onsubmit')
        || form.querySelectorAll('script').length !== 1 || script.attributes.length !== 1
        || !button || button.type !== 'submit' || button.value || !['', 'submit'].includes(button.name)
        || button.matches('[formaction],[formmethod],[formtarget],[formenctype]')
        || !option || option.type !== 'hidden' || (qty && (!['number', 'text', 'hidden'].includes(qty.type) || qty.value !== '1'))
        || (utf8 && (utf8.type !== 'hidden' || utf8.value !== '✓'))
        || [...form.elements].some(el => el.matches(':disabled') || ![button, qty, option, utf8].includes(el))) return null;
    return { id: option.value, script: script.getAttribute('src'), submit: button.name, quantity: !!qty,
      price: button.getAttribute('data-selected-price') };
  });
  exact(info && info.id === input.variant && /^\/assets\/instant-checkout-[0-9a-f]{64}\.js$/.test(info.script));
  const binding = { kind: 'bigcartel', path: '/cart', id: info.id, quantity: info.quantity };
  const descriptor = (product, offer, url) => {
    const parent = product.sku;
    const group = offer.additionalProperty;
    exact(nativeId(parent) && parent !== info.id && offer.sku === info.id && product.url === url && offer.url === url
      && Array.isArray(group) && group.length === 1 && Object.keys(group[0]).length === 3
      && group[0]['@type'] === 'PropertyValue' && group[0].propertyID === 'item_group_id' && group[0].value === parent
      && !('checkoutPageURLTemplate' in offer)
      && (info.price === null || money(info.price) === money(offer.price)));
    return ['bigcartel', parent, info.id, info.script, info.submit, info.quantity];
  };
  return { root, binding, descriptor };
}

module.exports = { wix, magento, magentoPath, salesforce, squareOffer, cartBinding, cartel, boundRoute, checkBoundPost };
