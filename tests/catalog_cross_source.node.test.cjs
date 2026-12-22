'use strict';

// A single independent set of expectations for native listings, Shopify
// Storefront and Global Catalog. Never compute a provider's expected answer
// from the primary scorer. Only fixture domains are used.
const test = require('node:test');
const assert = require('node:assert/strict');
const { exactProductRank, strongCatalogMatch } = require('../src/services/catalogDiscovery');
const { buildFindProductsMultiContext, applyFindProductsMultiPolicy } = require('../src/findProductsMulti/policy');
const host = 'shop.example.com';
const id = 'gid://shopify/Product/52';
const sources = ['shopify_storefront', 'shopify_global_catalog'];
const opt = (name, value) => ({ name, value });
const variant = (...selected_options) => ({ selected_options });
const bare = title => ({ title });
const sku = n => 'gid://shopify/ProductVariant/' + (100 + n);
const provider = (title, variants) => ({
  id, title, brand: 'Frostvale',
  variants: variants.map((v, n) => ({
    id: sku(n), title: v.title || (v.selected_options?.length ? 'presentation' : 'Default Title'), seller: { name: 'Frostvale', domain: host },
    url: 'https://' + host + '/products/listing?variant=' + (100 + n),
    options: (v.selected_options || []).map(({ name, value }) => ({ name, label: value })),
    availability: { available: v.available !== false },
  })),
});
function enabled(t) {
  const key = 'MCP_GENERAL_CATALOG_SEARCH_ENABLED';
  const old = process.env[key];
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  process.env[key] = '1';
}

// Reproduce the independent controller census. Keep the product names
// strictly in test data. A new product noun must never need registration.
const productTypes = [
  'Graphic Tee', 'T-Shirt', 'Hoodie', 'Sweatshirt', 'Crewneck', 'Polo', 'Tank Top',
  'Leggings', 'Shorts', 'Skirt', 'Cap', 'Beanie', 'Scarf', 'Jersey',
  'Vest', 'Cardigan', 'Blouse', 'Swimsuit', 'Pajama Set', 'Socks', 'Jacket',
  'Jeans', 'Runner', 'Sneaker', 'Slippers', 'Clogs', 'Heels', 'Flats',
  'Slides', 'Mules', 'Cleats', 'Boots', 'Belt', 'Sunglasses', 'Necklace',
  'Bracelet', 'Earrings', 'Keychain', 'Phone Case', 'Umbrella', 'Wallet', 'Tote Bag',
  'Watch Strap', 'Pillow', 'Throw Blanket', 'Rug', 'Towel', 'Candle', 'Vase',
  'Picture Frame', 'Art Print', 'Poster', 'Planter', 'Bowl', 'Mug', 'Kettle',
  'Skillet', 'Doormat', 'Curtain', 'Duvet Cover', 'Wall Clock', 'Mirror', 'Basket',
  'Lamp', 'Faucet', 'Cabinet Knob', 'Sofa', 'Couch', 'Armchair', 'Dining Chair',
  'Bar Stool', 'Bench', 'Ottoman', 'Bookshelf', 'Dresser', 'Nightstand', 'Bed Frame',
  'Desk', 'Coffee Table', 'Router', 'Monitor', 'Tablet', 'Mouse', 'Charger',
  'Cable', 'Controller', 'Earphones', 'Headphone', 'Headphones', 'Speaker', 'Smartwatch',
  'Keyboard', 'Drone', 'Microphone', 'Projector', 'Laptop Sleeve', 'Puzzle', 'Plush',
  'Action Figure', 'Skateboard', 'Yoga Mat', 'Water Bottle', 'Dog Collar', 'Leash', 'Notebook',
  'Pencil Case', 'Tie Dye Tee', 'Colored Pencil Set', 'Hair Pomade', 'Helmet', 'Backpack',
];
const census = [
  variant(opt('Color','Black')), variant(opt('Color','Black'),opt('Size','M')), bare('Black / M'),
  variant(opt('Color','Black / White')), variant(opt('Color','Cream')), variant(opt('Color','Navy / Cream')),
  variant(opt('Color','Heather Grey')), variant(opt('Finish','Matte')), variant(opt('Finish','Brushed Nickel')),
  variant(opt('Material','Oak')), variant(opt('Color','Walnut'),opt('Material','Oak')),
  variant(opt('Size','M')), variant(opt('Size','Large')), {},
];

function* cases() {
  for (const noun of [...productTypes, 'Earbud', 'Shade Tree Tee', 'Tie Dye Sweatshirt', 'Cedar Pencil Box',
    'Kestrel', 'Frostvale Prototype', 'Nimbus Series', 'Papier Peint', 'Tapis', 'Mochila', '手提包']) {
    const title = 'Northwind ' + noun + ' #02';
    for (const v of [...census, variant(opt('Colour','Metallic')), variant(opt('Color','Cream / Metallic'))]) {
      yield ['product census', title, title, v, 3];
    }
    for (const wrong of [variant(opt('Color','Black #03')), variant(opt('Color','Wide / M')),
      variant(opt('Number','03'), opt('Color','Cream')), variant(opt('Shade','Plum'))]) {
      yield ['contradictory option', title, title, wrong, 0];
    }
  }
  for (const [title, value] of [
    ['Jumper #02 Large', 'Black X-Large'], ['Jumper #02 Large', 'Black Youth L'],
    ['Lipstick #02 Fig Mini', 'Fig Full Size'], ['Shirt #02 Small', 'Blue X-Small'],
  ]) yield ['embedded size conflict', title, title, variant(opt('Color', value)), 0];
  for (const title of ['Lip Cream','Face Cream','Sofa Velvet','Wall Panel Metallic','Hair Cream','Eyeshadow Cream Metallic']) {
    for (const finish of ['Matte','Satin','Glossy']) {
      yield ['name with a finish option', title, title, variant(opt('Finish',finish)), 3];
    }
  }
  const sizes = [
    ['Large', 'L'], ['Small', 'S'], ['Medium', 'M'], ['X-Large','XL','Extra Large'],
    ['X-Small','XS','Extra Small'], ['Youth M','Youth Medium'], ['Petite L','Petite / L'],
    ['XXL','XX-Large','Extra Extra Large'], ['XXS','XX-Small'], ['Tall Large','Tall L'],
  ];
  for (const [requested, ...aliases] of sizes) {
    for (const offered of sizes.flat()) {
      const expected = [requested, ...aliases].includes(offered) ? 3 : 0;
      for (const base of ['Unseen Garment', 'Unseen Garment #02']) {
        const query = base + ' ' + requested;
        for (const v of [bare('Black / ' + offered), variant(opt('Color','Black'), opt('Size',offered))]) {
          yield ['size within title', query, query, v, expected];
          yield ['requested size', base, query, v, expected];
        }
      }
    }
  }
  for (const base of ['Lipstick #02 Fig Mini', 'Serum #02 Travel Size', 'Face Serum Mini']) {
    for (const value of ['Standard', 'Large', 'Small', 'Default Title']) {
      yield ['format vs size', base, base, variant(opt('Size',value)), 0];
    }
  }
  for (const title of ['Graphic Tee #02', 'Sweatshirt #02', 'Pencil Case #02', 'Tie Dye Tee #02']) {
    yield ['typed request', title, title + ' Black', variant(opt('Color','Black')), 3];
    yield ['typed conflict', title, title + ' Black', variant(opt('Color','White')), 0];
    yield ['unrelated color attribute', title, title, variant(opt('Color','Black / X-Large')), 0];
    yield ['color conflicts with title', title + ' Cream', title + ' Cream', variant(opt('Color','Plum')), 0];
    yield ['number conflict', title, title, variant(opt('Color','Black #04')), 0];
  }
  // Cross every requested value with every offered value. Check raw
  // merchant labels, structured options and the absence of a code.
  for (const [kind, code, role, choices] of [
    ['Graphic Tee', ' #07', 'Size', ['XS', 'S', 'M', 'L', 'XL', 'XXL']],
    ['Runner', ' #07', 'Width', ['Narrow', 'Regular', 'Wide', 'Extra Wide']],
    ['Hiking Shoes', ' #08', 'Width', ['Narrow', 'Regular', 'Wide', 'Extra Wide']],
  ]) {
    const root = kind + code;
    for (const requested of choices) for (const offered of choices) {
      const title = root + ' ' + requested;
      const signal = opt(role, offered);
      const color = opt('Color','Black / White');
      for (const v of [variant(color,signal), variant(signal,color), bare('Black / White / ' + offered)]) {
        yield ['model option order', title, title, v, requested === offered ? 3 : 0];
        yield ['model option suffix', root, title, v, requested === offered ? 3 : 0];
      }
    }
  }
  const qualifiers = [
    ['Size', ['Mini', 'Full Size', 'Travel Size', 'Value Size']],
    ['Finish', ['Soft Matte', 'Velvet Matte', 'High Shine', 'Velvet', 'Matte', 'Satin', 'Glossy', 'Dewy']],
    ['Width', ['Narrow', 'Wide', 'Extra Wide', 'Regular']],
  ];
  for (const [role, values] of qualifiers) {
    const kinds = role === 'Width' ? ['Trail Runner', 'Walking Shoe'] : ['Lipstick', 'Foundation'];
    for (const kind of kinds) {
      for (const request of values) for (const actual of values) {
        for (const coded of [true, false]) {
          const root = kind + (coded ? (role === 'Width' ? ' #07' : ' #02 Fig') : '');
          for (const measure of ['', ' 30 ml']) {
            const title = root + ' ' + request + measure;
            const display = coded && role !== 'Width' ? 'Fig ' + actual : actual;
            for (const v of [variant(opt(role, actual)), bare(display), bare(display + measure)]) {
              // Velvet can be part of an uncoded name. Explicit finishes
              // and finishes following a coded shade still have to agree.
              if (request === 'Velvet' && !coded) {
                yield ['ambiguous product name', title, title, v, 3];
                const marked = title.replace('Velvet', 'Velvet Finish');
                yield ['explicit finish', marked, marked, v, actual === request ? 3 : 0];
              } else yield [role + ' agreement', title, title, v, actual === request ? 3 : 0];
            }
          }
        }
      }
    }
  }
  for (const kind of ['Artist Series', 'Frostvale', 'Mineral Stick', 'Cosmic Collection']) {
    const title = kind + ' #02';
    // A bare model need not belong to a product type known by the gateway.
    yield ['unspecified model color', title, title, variant(opt('Color', 'Plum')), 3];
    yield ['same variant evidence', title, title, variant(opt('Color', '#02 Plum')), 3];
  }
  for (const kind of ['Eye Pencil', 'Hair Dye', 'Brow Pencil', 'Hair Colour', 'Lip Liner', 'Cheek Tint', 'Brow Gel', 'Kohl Pencil', 'Color Corrector']) {
    const title = kind + ' #02';
    for (const color of ['Black', 'Plum', 'Chestnut Brown']) {
      yield ['unproven shade', title, title, variant(opt('Color', color)), 0];
      yield ['unproven shade', title, title, bare(color + ' / M'), 0];
      yield ['numbered shade', title, title, variant(opt('Color', '#02 ' + color)), 3];
    }
  }
  for (const kind of ['Graphic Tee', 'Travel Duffel', 'Runner', 'Headphones', 'Water Bottle', 'Hiking Boots']) {
    const title = kind + ' #07';
    for (const color of ['Black / White','Black/White','Navy - Heather','Red | White | Blue','Sun Yellow / Rose Gold']) {
      yield ['two-tone', title, title, variant(opt('Color', color)), 3];
      yield ['two-tone', title, title, variant(opt('Size','XL'), opt('Colour',color)), 3];
      yield ['two-tone', title, title, bare(color + ' / XL'), 3];
      yield ['two-tone', title, title, bare(color), 3];
    }
    for (const tone of ['Matte', 'Metallic', 'Cream', 'Navy / Cream', 'Black / Matte']) {
      yield ['color role', title, title, variant(opt('Color', tone)), 3];
    }
    for (const invalid of ['Wide / M', 'Wide', 'Black / #08', 'Narrow / Wide', 'Black / Refill', 'Black / US 9']) {
      yield ['invalid color', title, title, variant(opt('Color', invalid)), 0];
    }
  }
  for (const kind of ['Lipstick', 'Serum', 'Eye Pencil']) {
    for (const color of ['Rose / Gold', 'Rose-Gold', 'Rose - Gold']) {
      const title = kind + ' #02 Rose Gold';
      yield ['full compound shade', title, title, variant(opt('Shade', color)), 3];
      yield ['partial compound shade', kind + ' #02 Rose', kind + ' #02 Rose', variant(opt('Shade', color)), 0];
    }
  }
  for (const kind of ['Lipstick', 'Foundation', 'Face Serum']) {
    for (const shade of ['Fig', 'Rose Gold', 'Light Medium', 'Warm Beige']) {
      const root = kind + ' #02 ' + shade;
      const name = opt('Color', shade);
      const number = opt('Number', '02');
      const combined = opt('Shade', '#02 ' + shade);
      for (const suffix of ['', ' Mini', ' 30 ml', ' 1.7 fl. oz.', ' Soft Matte', ' 3.5g (0.12 oz)']) {
        const title = root + suffix;
        for (const v of [bare(shade), bare(shade + ' #02'), variant(name), variant(combined),
          variant(name, number), variant(number, name), variant(number, combined), variant(combined, number)]) {
          yield ['whole shade', title, title, v, 3];
        }
        for (const v of [bare('#03 ' + shade), variant(opt('Shade', '#2 ' + shade)), variant(opt('Color', 'Plum')),
          variant(opt('Number', '03'), name), variant(name, opt('Number', '03')), bare(shade + ' #03 / 1.7 oz')]) {
          yield ['conflict', title, title, v, 0];
        }
        if (shade.includes(' ')) yield ['partial shade', title, title, variant(opt('Color', shade.split(' ')[0])), 0];
      }
      for (const options of [[number, name], [name, number], [combined], [combined, number], [number, combined]]) {
        yield ['split shade', kind, root, variant(...options), 3];
        yield ['reversed query', kind, '#02 ' + shade + ' ' + kind, variant(...options), 3];
      }
      for (const pack of ['2 Pack', 'Pack of 2', 'Set of 3', 'Refill', 'Deluxe Sample']) {
        yield ['structured format', root, root, variant(opt('Shade', '#02 ' + shade + ' (' + pack + ')')), 1];
        yield ['alternate only', root, root, bare('#02 ' + shade + ' (' + pack + ')'), 1];
        yield ['explicit format', root, root + ' ' + pack, variant(combined, opt('Style', pack)), 3];
        yield ['explicit format', kind, root + ' ' + pack, variant(combined, opt('Type', pack)), 3];
        yield ['requested format missing', kind, root + ' ' + pack, variant(combined), 0];
        yield ['requested format missing', root, root + ' ' + pack, variant(combined), 0];
        yield ['requested format conflicts', kind, root + ' ' + pack, variant(combined, opt('Style', 'Pack of 8')), 0];
        yield ['wrong format shade', root, root, bare('#02 Plum (' + pack + ')'), 0];
      }
      for (const [title, wrong] of [['30 ml', '50 ml'], ['3.5g', '5g'], ['1.7 fl oz', '0.5 fl oz']]) {
        yield ['explicit size', root, root + ' ' + title, variant(name, opt('Size', title)), 3];
        yield ['explicit size absent', kind, root + ' ' + title, variant(combined), 0];
        yield ['size conflict', root + ' ' + title, root + ' ' + title, bare('#02 ' + shade + ' ' + wrong), 0];
        yield ['size conflict', root + ' ' + title, root + ' ' + title, variant(name, opt('Size', wrong)), 0];
        yield ['size conflict', root + ' ' + title, root + ' ' + title, bare('#02 ' + shade + ' / ' + wrong), 0];
      }
    }
  }
  for (const kind of ['Graphic Tee','Pendant Lamp','Field Mug','Tote','Trail Runner','Headphones','Desk','Water Bottle']) {
    const title = kind + ' #07';
    for (const color of ['Black', 'Deep Blue', 'Rose Gold']) {
      for (const size of ['M', 'XL', 'US 9.5', 'EU 42']) {
        const c = opt('Color', color), s = opt('Size', size);
        for (const v of [variant(c,s), variant(s,c), bare(color + ' / ' + size), bare(size + ' | ' + color)]) {
          yield ['model', title, title, v, 3];
        }
        yield ['conflict', title, title, variant(c, opt('Number','08'),s), 0];
      }
    }
  }
  for (const kind of ['Trail Shoes', 'Running Boot', 'Court Sneaker']) {
    for (const system of ['US','EU','UK']) {
      for (const code of ['', ' #07']) {
        const title = kind + code + ' ' + system + ' 9.5';
        for (const size of ['9.5', '10']) {
          yield ['shoe region', title, title, variant(opt('Shoe Size', system + ' ' + size)), size === '10' ? 0 : 3];
        }
      }
    }
  }
  for (const kind of ['Coffee Beans', 'Face Serum', 'Desk Mat', 'Water Bottle']) {
    for (const [size, wrong] of [['30 ml', '50ml'], ['4.5 kg', '5kg'], ['0.5 fl oz', '1.7 fl. oz.'], ['60cm', '80 cm']]) {
      const title = kind + ' ' + size;
      yield ['plain measurement', title, title, variant(opt('Size', wrong)), 0];
      yield ['plain measurement', title, title, variant(opt('Size', size)), 3];
    }
  }
  for (const kind of ['Dish Soap','Desk Lamp','Lamp','Lipstick #02 Fig','Face Serum #02 Rose Gold']) {
    for (const name of ['Pack', 'Type', 'Style', 'Quantity', 'Title']) {
      for (const format of ['1 Pack','Pack of 1','Set of 1','2-Pack','Pack of 2','Refill','Sample']) {
        yield ['unit', kind, kind, variant(opt(name, format)), format.includes('1') ? 3 : 1];
      }
    }
  }
}

test('independent variant expectations across three sources', async t => {
  enabled(t);
  const { matchCatalogProducts } = await import('../mcp-server/src/federatedCatalogMatch.js');
  const failures = new Map();
  let total = 0;
  for (const [group, title, query, v, expected] of cases()) {
    const primary = { title, variants: [v] };
    const row = provider(title, [v]);
    const ranks = [exactProductRank(query, primary)];
    for (const source of sources) {
      const [r] = matchCatalogProducts([row], { query, source, market: 'US', currency: 'USD', sellerHost: host });
      ranks.push(!r ? 0 : r.item.related_format ? 1 : 3);
    }
    total++;
    // A single generic noun cannot override a primary clarification.
    if (ranks[0] === (query === 'Lamp' ? 0 : expected) && ranks.slice(1).every(rank => rank === expected)) continue;
    const key = group + ' expected ' + expected + ' actual ' + ranks.join('/');
    const summary = failures.get(key) || { count: 0, query, title, v };
    summary.count++;
    failures.set(key, summary);
  }
  t.diagnostic(total + ' variant cases, each scored by all three sources');
  for (const [k, v] of failures) t.diagnostic(k + ' ' + JSON.stringify(v));
  assert.equal(failures.size, 0);
});

test('partner catalog preserves sole listing data across the complete product census', async t => {
  const { catalogItemsOf } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { observeProduct } = await import('../mcp-server/src/catalogOptionProof.js');
  let total = 0, withheld = 0;

  for (const [kind, title, query, variant, expected] of cases()) {
    const p = provider(title, [variant]);
    const v = p.variants[0];
    v.source_id = v.id + '?shcgid=fixture&shclid=option';
    v.price = { amount: 995, currency: 'USD' };
    // Replicate one lossless wire response with NO supplied sibling count.
    observeProduct(p, { ...p, variants: [{ ...v, id: v.source_id }] },
      { source: 'shopify_global_catalog', currency: 'USD' });
    const [asked] = catalogItemsOf([p], { query, currency: 'USD' });
    assert.equal(asked.matched_shopify_variant_id, undefined);
    // Determine the display expectation from the independent fixture, not
    // the matcher. A missing axis or free-form title is not a disagreement.
    const conflict = expected === 0 && !!variant.selected_options?.length &&
      ['requested size', 'typed conflict', 'model option suffix', 'requested format conflicts'].includes(kind);
    assert.equal(!asked.catalog_list_price, conflict, [kind, query, JSON.stringify(variant)].join(' '));
    if (conflict) {
      withheld++;
      assert.notEqual(query, title);
      assert.equal(asked.catalog_available, null);
      assert.equal(asked.shcgid, undefined);
    }
    const original = asked.catalog_list_price ? asked : asked.catalog_variants[0];
    assert.equal(original.product_url, v.url);
    assert.equal(original.shcgid, 'fixture');
    assert.equal(original.shclid, 'option');
    assert.equal(original.catalog_list_price.amount_minor, 995);
    assert.equal(original.catalog_available, v.availability.available);
    const [item] = catalogItemsOf([p], { query: title, currency: 'USD' });
    assert.equal(item.product_url, v.url);
    assert.equal(item.shcgid, 'fixture');
    assert.equal(item.shclid, 'option');
    assert.equal(item.catalog_list_price.amount_minor, 995);
    assert.equal(item.catalog_available, v.availability.available);
    assert.equal(item.variant_id, undefined);
    assert.equal(item.price_is_informational, true);
    total++;
  }
  // Independent negative cells in the existing matrix. No withheld
  // listing may be a positive or a related-format product.
  assert.equal(withheld, 586);
  t.diagnostic((total - withheld) + ' original leads, ' + withheld + ' option conflicts, 10000 product-only leads');
  assert.equal(total, 10000);
});

test('option order never hides a matching variant or turns a related product into an exact one', async t => {
  enabled(t);
  const { matchCatalogProducts } = await import('../mcp-server/src/federatedCatalogMatch.js');
  const title = 'Lipstick #02 Rose Gold';
  const standard = bare('#02 Rose Gold');
  const related = bare('#02 Rose Gold (Refill)');
  const wrong = bare('#03 Rose Gold');
  for (const source of sources) {
    for (const variants of [[standard, related, wrong], [wrong, related, standard], [related, standard, wrong],
      [wrong, related], [related, wrong], [wrong]]) {
      const selected = variants.includes(standard) ? standard : variants.includes(related) ? related : null;
      const rows = matchCatalogProducts([provider(title, variants)], { query: title, source, market: 'US', currency: 'USD', sellerHost: host });
      assert.equal(strongCatalogMatch(title, { title, variants }), selected === standard);
      assert.deepEqual(rows.flatMap(r => r.item.catalog_variants.map(v => v.shopify_variant_id)),
        selected ? [sku(variants.indexOf(selected))] : []);
      assert.equal(!!rows[0]?.item.related_format, selected === related);
    }
  }
});

test('a wrong shade cannot erase a real related option in the first-page policy', async t => {
  enabled(t);
  const query = 'Frostvale Lipstick #02 Fig';
  const { intent, adjustedPayload } = await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
  });
  for (const variants of [[bare('#02 Fig (Refill)'), bare('#03 Rose')], [bare('#03 Rose'), bare('#02 Fig (Refill)')]]) {
    const row = { title: 'Lipstick #02 Fig', brand: 'Frostvale', price: 25, currency: 'USD', product_id: 'mixed', variants };
    const page = applyFindProductsMultiPolicy({ intent, requestPayload: adjustedPayload, rawUserQuery: query,
      generalCatalogHop: true, metadata: {}, response: { success: true, products: [row], total: 1 } });
    assert.equal(strongCatalogMatch(query, row), false);
    assert.equal(page.products?.[0]?.product_id, 'mixed');
    assert.notEqual(page.metadata?.search_decision?.catalog_match, 'exact');
  }
});

test('a literal scenario or mission stays local, only after a complete, safe and priced singleton', async t => {
  enabled(t);
  const { primaryAllowsSupplement, carryPrimaryDecision } = await import('../mcp-server/src/catalogPrimaryDecision.js');
  for (const query of ['Frostvale Travel Mug Stencils', 'Frostvale Starter Kit']) {
    const { intent, adjustedPayload } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    const row = { title: query, price: 20, currency: 'USD', product_id: 'single' };
    const run = (response = {}, options = {}) => applyFindProductsMultiPolicy({
      intent, requestPayload: adjustedPayload, rawUserQuery: query, generalCatalogHop: true,
      metadata: {}, response: { success: true, total: 1, products: [row], ...response }, ...options,
    });
    const answer = run();
    assert.equal(answer.metadata.search_decision.decision_lock_reason, 'literal_singleton', query);
    assert.equal(answer.products[0].product_id, 'single');
    assert.equal(primaryAllowsSupplement(answer), false);
    assert.equal(primaryAllowsSupplement(carryPrimaryDecision(answer, { products: answer.products })), false);
    for (const [response, options] of [
      [{ metadata: { route_health: { partial: true } } }], [{ metadata: { fallback_adopted: true } }],
      [{ total: 2 }], [{ has_more: true }], [{ metadata: { external_seed_query_timeout: true } }],
      [{ metadata: { search_decision: { decision_locked: true, final_decision: 'strict_empty' } } }],
      [{ metadata: { search_quality_contract_applied: true } }], [{ safety: { rules_applied: ['deny'] } }],
      [{ products: [row, row], total: 2 }], [{}, { generalCatalogHop: false }],
      [{}, { requestPayload: { search: { query, market: 'US', page: 2 } } }],
      ...[{ title: query + ' Pro' }, { currency: 'CAD' }, { price: null }, { available: false },
        { excluded_by_admission_id: 'deny' }, { suppressed_at: 'today' }].map(change => [{ products: [{ ...row, ...change }] }]),
    ]) {
      assert.notEqual(run(response, options).metadata.search_decision?.decision_lock_reason, 'literal_singleton',
        JSON.stringify([response, options]));
    }
  }
});

test('selection stays bounded and availability, pack and measurement evidence cannot cross SKUs', () => {
  const root = 'Lipstick #02 Fig';
  const standard = bare('#02 Fig');
  const pack = bare('#02 Fig (2 Pack)');
  const sold = { ...standard, available: false };
  assert.equal(exactProductRank(root, { title: root, variants: [sold, pack] }), 1);
  assert.equal(exactProductRank(root, { title: root, variants: [sold, bare('#03 Plum')] }), 0);
  assert.equal(exactProductRank(root + ' 2 Pack', { title: root, variants: [standard, bare('#03 Plum (2 Pack)')] }), 0);
  assert.equal(exactProductRank(root + ' 30 ml', { title: root, variants: [standard, bare('#03 Plum / 30ml')] }), 0);
  for (const title of [root, 'Face Serum', 'Face Serum 30 ml']) {
    for (const bad of [sold, { variant_attributes: { available_for_sale: false } }, null]) {
      assert.equal(strongCatalogMatch(title, { title, variants: [bad] }), false);
    }
    assert.equal(strongCatalogMatch(title, { title, variants: Array(101).fill(standard) }), false);
    const query = title + ' 30ml';
    assert.equal(strongCatalogMatch(query, { title: query, variants: [bare('30.0 ml')] }), true);
  }
});

test('complete first pages distinguish model colors, unsupported shades and conflicting qualifiers', async t => {
  enabled(t);
  for (const [title, v, good] of [
    ['Graphic Tee #02', variant(opt('Colour','Black / White')), true],
    ['Travel Duffel #02', variant(opt('Color','Navy - Heather')), true],
    ['Runner #02 Wide', variant(opt('Width','Wide')), true],
    ['Runner #02 Wide', variant(opt('Width','Narrow')), false],
    ['Eye Pencil #02', variant(opt('Color','Plum')), false],
    ['Hair Dye #02', variant(opt('Color','Black')), false],
    ['Graphic Tee #02', variant(opt('Color','Wide / M')), false],
    ['Lipstick #02 Fig Velvet', bare('Fig Matte'), false],
    ['Lipstick #02 Fig Mini', bare('Full Size'), false],
    ['Lipstick #02 Fig Full Size', bare('Mini'), false],
    ['Lipstick #02 Fig Mini', variant(opt('Size','Mini')), true],
  ]) {
    const query = 'Frostvale ' + title;
    const { intent, adjustedPayload } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    const product = { title, brand: 'Frostvale', price: 20, currency: 'USD', product_id: 'check', variants: [v] };
    const result = applyFindProductsMultiPolicy({ intent, requestPayload: adjustedPayload, rawUserQuery: query,
      generalCatalogHop: true, metadata: {}, response: { success: true, total: 1, products: [product] } });
    const match = result.metadata.search_decision.catalog_match;
    if (good) {
      assert.notEqual(match, 'specific_miss', title);
      assert.equal(result.products[0]?.product_id, 'check', title);
    } else assert.notEqual(match, 'named', title);
  }
});

test('all 111 product types retain their eligible exact page across 14 option shapes', async t => {
  enabled(t);
  assert.equal(new Set(productTypes).size, 111);
  assert.equal(census.length, 14);
  for (const noun of productTypes) {
    const query = 'Northwind ' + noun + ' #02';
    const { intent, adjustedPayload } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    for (const sku of census) {
      const row = { product_id: 'exact', title: query, brand: 'Northwind', price: 12,
        currency: 'USD', in_stock: true, variants: [sku] };
      const run = product => applyFindProductsMultiPolicy({
        intent, requestPayload: adjustedPayload, rawUserQuery: query, generalCatalogHop: true,
        metadata: { brand_entities: ['Northwind'], brand_query_detected: true },
        response: { status: 'success', success: true, total: 1, has_more: false, products: [product] },
      });
      let answer = run(row);
      assert.notEqual(answer.metadata.search_decision.catalog_match, 'specific_miss', query);
      // The bare leash has no product-side pet evidence. Confirm the
      // independent domain gate stays in force, then supply that evidence.
      if (noun === 'Leash') {
        assert.equal(answer.products.length, 0);
        answer = run({ ...row, category: 'Pet Supplies', description: 'Dog leash and collar for pets' });
      }
      const ambiguous = sku.selected_options?.some(o => ['Color','Finish','Material'].includes(o.name));
      assert.equal(answer.metadata.search_decision.catalog_match, ambiguous ? undefined : 'named', query + ' ' + JSON.stringify(sku));
      assert.equal(answer.products[0]?.product_id, 'exact');
    }
  }
});

// catalogDecision passes this census partly because it was tuned on it. The
// score still shows what its word lists decide today. Lower the limit when the
// evidence improves. Do not remove exactProductRank before it reaches zero, or
// before each remaining case has a reviewed reason.
test('removal gate for the old ranker: evidence alone still accepts named mismatches', t => {
  const { catalogDecision } = require('../src/services/catalogDiscovery');
  const { evidenceDecision } = require('../src/services/catalogMatchComparison');
  let negatives = 0, current = 0, evidence = 0;
  for (const [, query, title, v, rank] of cases()) {
    if (rank === 3) continue;
    negatives++;
    const row = { title, brand: 'Frostvale', product_id: 'p', snapshot_id: 'r', variant_count: 1, variants: [{ id: 'v', snapshot_id: 'r', ...v }] };
    current += catalogDecision(query, row) === 'named';
    evidence += evidenceDecision(query, row) === 'named';
  }
  t.diagnostic(negatives + ' mismatches, wrongly named: current ' + current + ', evidence only ' + evidence);
  assert.equal(current, 0);
  assert.ok(evidence <= 1114, 'evidence only: ' + evidence);
});
