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
  return !!binding && ['magento', 'sfcc', 'square', 'wix'].includes(binding.kind) && binding.path === path;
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

function squareOffer(item, aggregate, input, money) {
  exact(item && item.fullUrl === input.path && item.soldOut === false && item.onSale === false
    && typeof item.title === 'string' && item.title.trim() && Array.isArray(item.variants)
    && item.variants.length > 1 && item.variants.length <= 100 && aggregate.offerCount === item.variants.length
    && aggregate.priceCurrency === 'USD' && aggregate.availability === 'InStock'
    && Object.keys(aggregate).every(k => ['@type', '@context', 'lowPrice', 'highPrice', 'availability', 'offerCount', 'priceCurrency'].includes(k)));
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
  exact(selected && money(aggregate.lowPrice) === Math.min(...prices) && money(aggregate.highPrice) === Math.max(...prices));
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

async function wix(page, input) {
  const root = page.locator('[data-hook="product-page"]');
  if (!input.path.startsWith('/product-page/') || !await root.count()) return null;
  exact(await root.count() === 1 && await root.locator('button[data-hook="add-to-cart"]:visible').count() === 1
    && !await root.locator('[data-hook="product-options-inputs"] :is(input,button,select,textarea,[role=combobox])').count());
  const sku = root.locator('[data-hook="sku"]');
  const quantity = root.locator('[data-hook="product-quantity-counter"] input');
  exact(await sku.isVisible() && (await sku.innerText()).trim() === 'SKU: ' + input.variant
    && await quantity.inputValue() === '1');
  return { root, binding: { kind: 'wix', path: '/api/cart/add', id: input.variant } };
}

module.exports = { wix, magento, magentoPath, salesforce, squareOffer, boundRoute, checkBoundPost };
