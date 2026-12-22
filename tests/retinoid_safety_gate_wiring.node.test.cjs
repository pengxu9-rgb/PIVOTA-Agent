// The loopback-only network guard goes first, so nothing below can reach a real host.
require('./agent_readiness_eval/_net_guard.cjs');

const assert = require('node:assert/strict');
const test = require('node:test');

process.env.NODE_ENV = 'test';

const app = require('../src/server');
const { buildSearchQualityContract } = require('../src/findProductsMulti/queryUnderstanding');
const { HEALTH } = require('./retinoid_safety_lexicon_phrases.cjs');

const {
  applyRetinoidSafetyNetForInvokeResponse,
  applyRetinoidSafetyNetToSearchBody,
  beautyProductIsRetinoidForSafety,
  buildBeautyMainlineRetrievalQueries,
  getSearchQualityContractHardConstraintResult,
  inferBeautyMainlineIntent,
  isBeautyProductContraindicatedForQuery,
  resolveBeautyRetinoidSafetyClasses,
  runInRetinoidSafetyContextForTest,
  scoreBeautyExternalSeedProduct,
} = app._debug;

const product = (id, title, category, description, extra = {}) => ({
  id,
  product_id: id,
  merchant_id: 'external_seed',
  title,
  category,
  product_type: category,
  description,
  price: 20,
  currency: 'USD',
  image_url: `https://fixture-cdn.invalid/${id}.jpg`,
  ...extra,
});
const RETINOL_SERUM = product('ret_serum', 'Retinol 0.5% Serum', 'serum', 'Face serum with retinol.');
const ACID_TONER = product('acid_toner', 'Glycolic Acid Toning Solution', 'toner', 'Exfoliating toner with glycolic acid.');
const PLAIN_SERUM = product('ha_serum', 'Hyaluronic Acid Serum', 'serum', 'Hydrating face serum.');
const contraindicated = (item, query) => isBeautyProductContraindicatedForQuery(item, query, inferBeautyMainlineIntent(query));

const COOLING_CLEANSER = product('mint', 'Peppermint Scrub Cleanser', 'cleanser', 'Cooling menthol face scrub.');
const REFUSALS = ['retinol-free serum', 'no retinol serum', "don't want retinol serum", '不要视黄醇 精华', '레티놀 없는 serum'];
const HEALTH_QUERIES = [
  'pregnancy safe serum', 'ttc serum', '怀孕 精华', 'preggo serum', 'serum 임산부', 'breastfeeding serum', 'serum 🤰', 'serum for kids',
  'on accutane serum', 'rosacea serum', 'redness serum', 'damaged barrier serum', 'stinging serum',
];

test('intent: only a plain no sets a rule; pregnancy, children, a prescription or a skin condition set none', () => {
  for (const query of REFUSALS) assert.deepEqual(inferBeautyMainlineIntent(query).safety, ['avoid_retinoids'], query);
  for (const query of [...HEALTH_QUERIES, 'moisturizer', 'retinol serum', 'acne treatment', 'sensitive skin serum', 'gentle cleanser']) {
    assert.deepEqual(inferBeautyMainlineIntent(query).safety, [], query);
  }
  // every phrase of the shared list, in every form, unless it names the retinoid it refuses ("allergic", "过敏")
  for (const phrase of Object.values(HEALTH).flat()) {
    for (const form of ['serum', 'cream', 'acne treatment', 'retinol serum', 'retinol cream']) {
      const query = `${form} ${phrase}`;
      if (/^retinol/.test(form) && /allergic|intolerance|过敏/.test(phrase)) continue;
      assert.deepEqual(inferBeautyMainlineIntent(query).safety, [], query);
    }
  }
});

test('gate: a plain no takes retinoids out and nothing else; a buyer\'s health takes out nothing', () => {
  for (const query of REFUSALS) {
    assert.equal(contraindicated(RETINOL_SERUM, query), true, query);
    assert.equal(contraindicated(PLAIN_SERUM, query), false, query);
  }
  assert.equal(contraindicated(ACID_TONER, 'retinol free toner'), false);
  for (const query of ['preggo serum', 'pregnancy safe serum', 'ttc serum', 'serum for kids', 'on accutane serum']) {
    assert.equal(contraindicated(RETINOL_SERUM, query), false, query);
  }
  for (const query of ['pregnancy safe toner', 'preggo toner', 'toner for kids', 'on accutane toner']) {
    assert.equal(contraindicated(ACID_TONER, query), false, query);
  }
  // cooling products and scrubs for sensitive skin
  for (const query of ['sensitive skin cleanser', 'gentle cleanser', 'rosacea cleanser', 'redness face wash']) {
    assert.equal(contraindicated(COOLING_CLEANSER, query), false, query);
  }
  // acids for a damaged barrier
  for (const query of ['peeling skin toner', 'over-exfoliated skin toner']) assert.equal(contraindicated(ACID_TONER, query), false, query);
});

test('retrieval: no search adds words about pregnancy, sensitivity or a damaged barrier on its own', () => {
  const added = ['pregnancy safe skincare brightening', 'daily sunscreen pregnancy safe', 'rosacea gentle cleanser fragrance free',
    'sensitive skin cleanser', 'barrier repair cream', 'gentle hydrating cleanser'];
  const own = 'retinol free brightening serum'; // what a buyer who asks for "retinol free" is also searched for
  for (const query of [...REFUSALS, 'preggo serum', 'serum for kids', 'rosacea cleanser', 'over-exfoliated cream', 'peeling serum']) {
    const queries = buildBeautyMainlineRetrievalQueries(query);
    assert.deepEqual(queries.filter((q) => added.includes(q)), [], query);
    assert.equal(queries.includes(own), ['retinol-free serum', 'no retinol serum', '不要视黄醇 精华'].includes(query), query);
  }
});

test('request context reaches the intent through the per-request store', () => {
  assert.ok(!inferBeautyMainlineIntent('serum').safety.includes('avoid_retinoids'));
  runInRetinoidSafetyContextForTest({ classes: ['retinoid_negation'], sources: ['profile'] }, () => {
    assert.deepEqual(inferBeautyMainlineIntent('serum').safety, ['avoid_retinoids']);
    assert.deepEqual(resolveBeautyRetinoidSafetyClasses('serum'), ['retinoid_negation']);
    assert.equal(contraindicated(RETINOL_SERUM, 'retinol serum'), true);
  });
  runInRetinoidSafetyContextForTest({ classes: [], sources: [] }, () => {
    assert.ok(!inferBeautyMainlineIntent('serum').safety.includes('avoid_retinoids'));
  });
});

test('product detection: retinoid names in every script, minus retinoid-free claims', () => {
  for (const [title, description] of [
    ['Retinol Night Cream', ''], ['Retinal Serum', ''], ['Granactive Retinoid Emulsion', ''], ['Tazarotene Cream', ''],
    ['Adapalene Gel', ''], ['Tretinoin Cream', ''], ['Retinyl Palmitate Lotion', ''], ['Night Cream', 'with retinoic acid'],
    ['레티놀 크림', ''], ['レチノール クリーム', ''], ['视黄醇面霜', ''], ['A醇精华', ''], ['Ретинол крем', ''],
  ]) {
    assert.equal(beautyProductIsRetinoidForSafety(product('x', title, 'cream', description)), true, title);
  }
  for (const [title, description] of [
    ['Barrier Cream Retinol-Free', 'Retinol-free face cream.'], ['Hyaluronic Serum', 'Hydrating.'], ['', ''],
  ]) {
    assert.equal(beautyProductIsRetinoidForSafety(product('x', title, 'cream', description)), false, title);
  }
  assert.equal(beautyProductIsRetinoidForSafety(null), false);
});

test('safety net: no id list or generated text still points at a removed product', () => {
  const body = {
    products: [RETINOL_SERUM, PLAIN_SERUM],
    reply: 'Retinol 0.5% Serum is the current lead; Hyaluronic Acid Serum is the comparison.',
    assistant_message: { role: 'assistant', content: 'Try the retinol 0.5% serum tonight.' },
    beauty_expert_v1: { next_actions: [{ type: 'compare', payload: { product_ids: ['ret_serum', 'ha_serum'] } }] },
    metadata: { search_trace: { raw_query: 'retinol 0.5% serum' }, note: 'Retinol 0.5% Serum' },
  };
  const out = applyRetinoidSafetyNetToSearchBody(body, ['retinoid_negation']);
  assert.deepEqual(out.products.map((p) => p.product_id), ['ha_serum']);
  assert.equal(out.reply, '');
  assert.equal(out.assistant_message.content, '');
  assert.equal(out.assistant_message.role, 'assistant');
  assert.deepEqual(out.beauty_expert_v1.next_actions[0].payload.product_ids, ['ha_serum']);
  // not prose: left as it is
  assert.equal(out.metadata.search_trace.raw_query, 'retinol 0.5% serum');
  assert.equal(out.metadata.note, 'Retinol 0.5% Serum');
  assert.deepEqual(out.metadata.retinoid_safety_net, { removed_count: 1, classes: ['retinoid_negation'], prose_cleared: 2 });
  // a title too short to be a name ("Gel") never clears prose
  const shortTitle = product('short', 'Gel', 'serum', 'Night gel with retinol.');
  const kept2 = applyRetinoidSafetyNetToSearchBody({ products: [shortTitle, PLAIN_SERUM], reply: 'Gel textures absorb fast.' }, ['x']);
  assert.deepEqual(kept2.products.map((p) => p.product_id), ['ha_serum']);
  assert.equal(kept2.reply, 'Gel textures absorb fast.');
  // prose that names only what is still served is kept
  const kept = applyRetinoidSafetyNetToSearchBody({ products: [RETINOL_SERUM, PLAIN_SERUM], reply: 'Hyaluronic Acid Serum hydrates.' }, ['x']);
  assert.equal(kept.reply, 'Hyaluronic Acid Serum hydrates.');
  assert.equal(kept.metadata.retinoid_safety_net.prose_cleared, undefined);
});

test('contract: a retinoid_forward exclusion rejects retinoid products, and only a plain no sets it', () => {
  const contract = buildSearchQualityContract({ rawQuery: 'retinol free serum', market: 'US' });
  assert.ok(contract.hard_constraints.exclusions.includes('retinoid_forward'));
  const gate = getSearchQualityContractHardConstraintResult(RETINOL_SERUM, contract, 'retinol free serum');
  assert.equal(gate.eligible, false);
  assert.ok(gate.reasons.includes('retinoid_forward_excluded'));
  assert.equal(getSearchQualityContractHardConstraintResult(PLAIN_SERUM, contract, 'retinol free serum').eligible, true);
  for (const query of ['face serum', 'pregnancy safe serum', 'trying to conceive serum']) {
    const other = buildSearchQualityContract({ rawQuery: query, market: 'US' });
    assert.ok(!other.hard_constraints.exclusions.includes('retinoid_forward'), query);
    assert.ok(!getSearchQualityContractHardConstraintResult(RETINOL_SERUM, other, query).reasons.includes('retinoid_forward_excluded'), query);
  }
});

test('safety net: removes retinoids from every product list in a body, and nothing else', () => {
  const body = {
    status: 'success',
    total: 3,
    products: [RETINOL_SERUM, PLAIN_SERUM, product('free', 'Retinol-Free Cream', 'cream', 'Retinol-free.')],
    metadata: { query_source: 'x', beauty_mainline_filter: { products: [RETINOL_SERUM, PLAIN_SERUM] } },
    beauty_expert_v1: { reco_bundle: { lead_picks: [RETINOL_SERUM], support_picks: [PLAIN_SERUM] } },
    tags: ['retinol', 'serum'],
  };
  const untouched = applyRetinoidSafetyNetToSearchBody(body, []);
  assert.equal(untouched, body);
  const out = applyRetinoidSafetyNetToSearchBody(body, ['retinoid_negation']);
  assert.deepEqual(out.products.map((p) => p.product_id), ['ha_serum', 'free']);
  assert.deepEqual(out.metadata.beauty_mainline_filter.products.map((p) => p.product_id), ['ha_serum']);
  assert.deepEqual(out.beauty_expert_v1.reco_bundle.lead_picks, []);
  assert.deepEqual(out.beauty_expert_v1.reco_bundle.support_picks.map((p) => p.product_id), ['ha_serum']);
  assert.deepEqual(out.tags, ['retinol', 'serum']);
  assert.equal(out.total, 2);
  assert.deepEqual(out.metadata.retinoid_safety_net, { removed_count: 3, classes: ['retinoid_negation'] });
  assert.equal(out.metadata.query_source, 'x');
  // nothing to remove: the very same body comes back
  const clean = { products: [PLAIN_SERUM], total: 1, metadata: {} };
  assert.equal(applyRetinoidSafetyNetToSearchBody(clean, ['retinoid_negation']), clean);
  // a body without metadata still gets the marker; non-objects pass through
  const bare = applyRetinoidSafetyNetToSearchBody({ products: [RETINOL_SERUM] }, ['x']);
  assert.deepEqual(bare, { products: [], metadata: { retinoid_safety_net: { removed_count: 1, classes: ['x'] } } });
  assert.equal(applyRetinoidSafetyNetToSearchBody(null, ['x']), null);
  assert.deepEqual(applyRetinoidSafetyNetToSearchBody([RETINOL_SERUM], ['x']), [RETINOL_SERUM]);
  // variants are not product lists (a variant list is never filtered on its own) ...
  const withVariants = { products: [{ ...PLAIN_SERUM, variants: [{ id: 'v1', title: 'Travel size' }, { id: 'v2', title: 'Full size' }] }] };
  assert.equal(applyRetinoidSafetyNetToSearchBody(withVariants, ['x']), withVariants);
  // ... but a product whose variant names a retinoid is a retinoid product, and goes as a whole
  const retinoidVariant = { products: [{ ...PLAIN_SERUM, variants: [{ id: 'v1', title: 'Retinol add-on' }] }] };
  assert.deepEqual(applyRetinoidSafetyNetToSearchBody(retinoidVariant, ['x']).products, []);
});

test('ranking: asking for "retinol free" moves products that say so; a buyer\'s health moves nothing', () => {
  const freeCream = product('free_cream', 'Daily Cream Retinol-Free', 'cream', 'Face cream.');
  const barrierCream = product('barrier_cream', 'Barrier Cream', 'cream', 'Face cream.');
  const acidCream = product('acid_cream', 'Glycolic Cream', 'cream', 'Face cream.');
  const plainCream = product('plain_cream', 'Daily Cream', 'cream', 'Face cream.');
  // against a plain cream, so words the search adds anyway cancel out
  const lead = (item, queryText) => {
    const score = (p) => scoreBeautyExternalSeedProduct({ product: p, queryText, intent: inferBeautyMainlineIntent('cream'), normalizedQuery: 'cream', queryTokens: ['cream'] }).score;
    return score(item) - score(plainCream);
  };
  const before = [freeCream, barrierCream, acidCream].map((item) => lead(item, 'cream today'));
  for (const ask of ['retinol free cream', 'cream with no retinol', '不要视黄醇 cream']) {
    assert.deepEqual([freeCream, barrierCream, acidCream].map((item, i) => lead(item, ask) - before[i]), [16, 10, 0], ask);
  }
  for (const words of ['cream pregnant', 'cream trying to conceive', 'cream 怀孕', 'cream for kids', 'cream on accutane']) {
    assert.deepEqual([freeCream, barrierCream, acidCream].map((item) => lead(item, words)), before, words);
  }
});

test('invoke net: query texts and request context decide; a failure leaves the answer as it was', () => {
  const body = () => ({ status: 'success', total: 2, products: [RETINOL_SERUM, PLAIN_SERUM], metadata: { query_source: 'x' } });
  const ids = (out) => out.products.map((p) => p.product_id);
  // no signal anywhere: the very same body
  const plain = body();
  assert.equal(applyRetinoidSafetyNetForInvokeResponse({ body: plain, queryTexts: ['retinol serum'] }), plain);
  // a signal in any of the query texts
  assert.deepEqual(ids(applyRetinoidSafetyNetForInvokeResponse({ body: body(), queryTexts: [null, 'retinol serum', '', 'no retinol'] })), ['ha_serum']);
  // a buyer's health is not one
  const health = body();
  assert.equal(applyRetinoidSafetyNetForInvokeResponse({ body: health, queryTexts: ['retinol serum for my 8 year old', 'I am pregnant'] }), health);
  // each text is read on its own: a negation ending one text does not bind to the name starting the next
  const split = body();
  assert.equal(applyRetinoidSafetyNetForInvokeResponse({ body: split, queryTexts: ['vitamin c serum, no', 'retinol cream', 'vitamin c serum, no'] }), split);
  // a signal in the request context only
  const ctx = { classes: ['retinoid_negation'], sources: ['profile'] };
  assert.deepEqual(ids(applyRetinoidSafetyNetForInvokeResponse({ body: body(), queryTexts: ['retinol serum'], requestContext: ctx })), ['ha_serum']);
  // anything that throws: the very same body, and the error is reported
  const errors = [];
  const hostile = { status: 'success', metadata: { query_source: 'x' }, reply: 'Retinol 0.5% Serum is the lead.' };
  Object.defineProperty(hostile, 'products', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(applyRetinoidSafetyNetForInvokeResponse({ body: hostile, queryTexts: ['no retinol'], onError: (e) => errors.push(e.message) }), hostile);
  assert.deepEqual(errors, ['boom']);
  // a failure on a non-object body passes it through
  assert.equal(applyRetinoidSafetyNetForInvokeResponse({ body: 'x', queryTexts: null }), 'x');
});

test('product detection: Korean and Russian retinoid names on the raw title, description, ingredients and INCI', () => {
  const p = (title, description, seed = {}) => ({ title, description, category: 'serum', seed_data: { description, ...seed } });
  for (const item of [
    p('레티놀 프리미엄 세럼', ''), p('레티날 나이트 크림', ''), p('레티노이드 앰플', ''),
    p('데일리 크림', '보습', { ingredients: ['정제수', '레티닐 팔미테이트'] }), p('나이트 세럼', '', { inci: '정제수, 레티닐팔미테이트' }),
    p('Крем с ретинолом', ''), p('Сыворотка', 'Содержит ретинола 0,3%.'), p('Крем ретиналь', ''), p('Ретиноидная сыворотка', ''),
    p('Night cream', '', { inci_list: ['Aqua', 'ретинол'] }), p('Serum', '', { snapshot: { title: '레티놀 세럼' } }),
    { title: 'Cream', ingredient_intel: { key_ingredients: [{ name: '레티놀' }] } },
  ]) {
    assert.equal(beautyProductIsRetinoidForSafety(item), true, JSON.stringify(item));
  }
  for (const item of [p('히알루론산 수분 세럼', ''), p('시카 진정 크림', ''), p('Увлажняющий крем с гиалуроновой кислотой', ''), p('Ретинолоподобный крем', '')]) {
    assert.equal(beautyProductIsRetinoidForSafety(item), false, JSON.stringify(item));
  }
});

test('product detection: a retinoid named only in a stand-in phrase is not a retinoid product, unless the ingredients name one', () => {
  const p = (title, description = '', seed = {}) => ({
    title, description, category: 'serum', seed_data: { description, ...seed },
    destination_url: `https://fixture-store.invalid/products/${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
  });
  const standIns = [
    p('Bakuchiol Retinol Alternative Serum'), p('Bio-Retinol Night Cream'), p('Phyto-Retinol Serum'), p('Retinol-Like Serum'),
    p('Retinol Substitute Cream'), p('Plant-Based Retinol Cream'), p('Botanical Retinol Oil'), p('Retinol Replacement Balm'),
    p('Gentle Alternative to Retinol Cream', 'Gentler than retinol.'), p('Retinol Alternative Serum', '', { key_ingredients: ['bakuchiol'] }),
    p('레티놀 대체 세럼'), p('视黄醇平替精华'), p('レチノール代替 美容液'),
  ];
  for (const item of standIns) assert.equal(beautyProductIsRetinoidForSafety(item), false, item.title);
  const realRetinoids = [
    p('Bakuchiol Retinol Alternative Serum', '', { inci: ['Aqua', 'Retinol'] }),
    p('Bakuchiol Retinol Alternative Serum', 'Contains 0.1% retinol.'),
    p('Retinol Alternative Serum', '', { key_ingredients: ['retinal'] }),
    p('Retinol Alternative Serum', '', { ingredient_intel: { active_ingredients: ['hydroxypinacolone retinoate'] } }),
    p('Retinol Like Butter Balm'), // no hyphen: a retinol balm, not a stand-in
    p('Retinol Night Cream'), p('레티놀 프리미엄 세럼'), p('Phyto Night Cream with Retinol'),
  ];
  for (const item of realRetinoids) assert.equal(beautyProductIsRetinoidForSafety(item), true, item.title);
});

test('product detection: a real retinoid named anywhere wins over any free-of or stand-in phrasing', () => {
  const p = (title, description = '', extra = {}) => ({ title, description, category: 'serum', ...extra });
  for (const item of [
    p('Retinol-Free Retinoid Serum (HPR)'),
    p('Advanced Retinol Serum', 'Visible results with no retinol irritation.'),
    p('Night Serum', 'Encapsulated retinal, without retinol side effects.'),
    p('Retinol-Free Night Cream', '', { inci: ['Aqua', 'Retinyl Palmitate'] }),
    p('Bakuchiol Retinol Alternative Serum', '', { ingredient_intel: { actives: ['retinal'] } }),
  ]) {
    assert.equal(beautyProductIsRetinoidForSafety(item), true, `${item.title} / ${item.description}`);
  }
  for (const item of [p('Retinol-Free Night Cream', 'Free of retinoids.'), p('Gentle Serum', 'An alternative to retinol, without retinol.')]) {
    assert.equal(beautyProductIsRetinoidForSafety(item), false, item.title);
  }
});

test('product detection: names, brands, scripts and fields review found missed', () => {
  const p = (title, extra = {}) => ({ title, category: 'serum', ...extra });
  const retinoids = [
    p('Vitamin A Serum'), p('Vit A Night Cream'), p('Vitamins A, C & E Body Oil'),
    p('Differin Gel'), p('Tazorac Cream'), p('Aklief Cream'), p('Epiduo Forte'), p('Altreno Lotion'), p('Acne Gel', { brand: 'Differin' }),
    p('视黄醛精华'), p('A醛面霜'), p('维A酸乳膏'), p('レチナール美容液'), p('เรตินอล เซรั่ม'), p('Crème rétinoïde'),
    p('Night Cream', { tags: ['retinol', 'anti-aging'] }), p('Night Cream', { body_html: '<p>With re<span class="x">tinol</span>.</p>' }),
    p('Night Cream', { variants: [{ title: 'Retinol 0.5% / 30ml' }] }), p('Night Cream', { short_description: 'A retinal cream.' }),
    p('Night Cream', { highlights: ['Contains adapalene'] }), p('Night Cream', { attributes: { key_active: 'Retinyl palmitate' } }),
    p('Night Cream', { ingredient_intel: { actives: [{ name: 'Hydroxypinacolone Retinoate' }] } }),
    p('Night Cream', { seed_data: { snapshot: { tags: ['tretinoin'] } } }),
  ];
  for (const item of retinoids) assert.equal(beautyProductIsRetinoidForSafety(item), true, JSON.stringify(item));
  for (const item of [p('Vita Coco Body Oil'), p('Aqua Vita Serum'), p('Vitamin C Serum'),
    p('Night Cream', { tags: ['hydrating'], variants: [{ title: '50ml' }] })]) {
    assert.equal(beautyProductIsRetinoidForSafety(item), false, JSON.stringify(item));
  }
});

// Not yet read by main's product check (the shared-family reader, #2507/#2508): this PR's own product
// reader caught these, but it was not carried over in the merge with main, because replacing main's
// reader would undo its reviewed exemptions (a Differin cleanser, vitamin A taken by mouth, an
// accessory phrase, a free claim in another script). Porting these onto main's reader is a follow-up.
test('product detection: names main\'s product check does not read yet', { todo: 'port onto the family reader' }, () => {
  const p = (title, extra = {}) => ({ title, category: 'serum', ...extra });
  for (const item of [
    p('Granactive Emulsion 2%'), p('سيروم ريتينول'), p('סרום רטינול'), p('रेटिनॉल सीरम'), p('Sérum au rétinol pur'),
    p('Crema al retinolo'), p('Retinol0.3 Serum'), p('Retin0l Cream'), p('Ret\u200Binol Serum'), p('Re\u00ADtinol Serum'),
    p('R E T I N O L Night Serum'),
  ]) {
    assert.equal(beautyProductIsRetinoidForSafety(item), true, JSON.stringify(item));
  }
  assert.equal(beautyProductIsRetinoidForSafety(p('Retina Display Cloth')), false);
});

test('product detection: the shared retinoid family, and a free claim never hides a retinoid named elsewhere', () => {
  const retinoids = [
    product('x', 'Vitamin A Night Cream', 'cream', ''), product('x', 'Retinyl Palmitate Moisturizer', 'cream', ''),
    product('x', 'Rétinoïde Crème de Nuit', 'cream', ''), product('x', 'Retinoide Nachtcreme', 'cream', ''),
    product('x', 'Differin Adapalene Gel 0.1%', 'gel', ''), product('x', 'Vitamin A Acetate Lip Balm', 'balm', ''),
    product('x', 'Night Cream', 'cream', 'Ingredients: aqua, vitamin a palmitate, glycerin'),
    product('x', '视黄醛精华', 'serum', ''), product('x', 'A醛晚霜', 'cream', ''), product('x', '维A醛面霜', 'cream', ''),
    product('x', '视黄酸乳液', 'lotion', ''), product('x', '阿达帕林凝胶', 'gel', ''), product('x', '他扎罗汀乳膏', 'cream', ''),
    product('x', '曲法罗汀', 'cream', ''), product('x', 'レチナール クリーム', 'cream', ''), product('x', 'トレチノイン', 'cream', ''),
    product('x', 'アダパレン ゲル', 'gel', ''), product('x', 'レチノイド セラム', 'serum', ''), product('x', 'トリファロテン', 'cream', ''),
    product('x', '아다팔렌 겔', 'gel', ''), product('x', '트레티노인 크림', 'cream', ''), product('x', '트리파로텐', 'cream', ''),
    product('x', 'Крем с ретинальдегидом', 'cream', ''), product('x', 'адапален гель', 'gel', ''), product('x', 'третиноин крем', 'cream', ''),
    product('x', 'трифаротен', 'cream', ''),
    // a free claim names what is absent; the retinoid named elsewhere is still there
    product('x', 'Retinol-Free Retinoid Serum (HPR)', 'serum', ''),
    product('x', 'Retinol-Free Night Cream', 'cream', '', { inci: 'Water, Retinyl Palmitate' }),
    product('x', 'Retinol-Free Vitamin A Serum', 'serum', ''),
    // a stand-in title is a retinoid when the ingredients name a family member
    product('x', 'Bakuchiol Retinol Alternative Serum', 'serum', '', { seed_data: { inci: ['Aqua', 'Vitamin A Palmitate'] } }),
    product('x', 'Bio-Retinol Night Cream', 'cream', '', { seed_data: { key_ingredients: ['视黄醛'] } }),
    // a free claim in the title, a script family name elsewhere
    product('x', 'Retinol-Free Night Cream', 'cream', '含视黄醛的晚霜。'),
  ];
  for (const item of retinoids) assert.equal(beautyProductIsRetinoidForSafety(item), true, `${item.title} ${item.inci || item.description}`);
  const notRetinoids = [
    product('x', 'Retinol-Free Bakuchiol Serum', 'serum', ''), product('x', 'Bio-Retinol Night Cream', 'cream', ''),
    product('x', 'Vitamin C Serum', 'serum', ''), product('x', 'Vitamin ACE Body Oil', 'oil', ''),
    product('x', 'Retinol-Free Moisturizer, no retinyl palmitate', 'cream', ''), product('x', '不含视黄醇 面霜 retinol-free', 'cream', ''),
    product('x', 'Retinol-free cream with bakuchiol, a gentler alternative to retinol', 'cream', ''),
    product('x', 'Retinoid-free Vitamin A-free cream', 'cream', ''), product('x', 'Retinol-free レチノールフリー クリーム', 'cream', ''),
    product('x', 'Retinol-Free 레티놀 프리 크림', 'cream', ''), product('x', 'Retinol-free крем без ретинола', 'cream', ''),
    // the claim and a stand-in phrase only in the description
    product('x', 'Bakuchiol Night Cream', 'cream', 'Retinol-free. A gentler alternative to retinol.'),
  ];
  for (const item of notRetinoids) assert.equal(beautyProductIsRetinoidForSafety(item), false, item.title);
});

test('product detection: vitamin A unless taken by mouth or an A&D protectant, brands unless an accessory, and a free claim in any script', () => {
  const p = (title, category, description = '', extra = {}) => product('x', title, category, description, extra);
  const retinoids = [
    p('Vitamin A Night Cream', 'cream'), p('Vit A Serum', 'serum'), p('Differin Adapalene Gel 0.1% Acne Treatment', 'treatment'),
    p('Vitamin A Free Moisturizer with Retinyl Palmitate', 'moisturizer'),
    // a decimal strength is never a "0% retinol" claim
    p('Retinol 1.0% Serum', 'serum', 'Serum with 1.0% retinol.'), p('1.0% Retinol Night Serum', 'serum'),
    // a claim never spans a sentence or names something else
    p('Night Serum', 'serum', 'With encapsulated retinol. Free shipping on orders over $50.'),
    p('Encapsulated Retinol, Free From Parabens', 'serum'), p('Retinol & Free-Radical Defense Cream', 'cream'),
    p('Night Cream', 'cream', 'Contains retinol; free from parabens.'),
    // a "no" far from the name is not about it
    p('Night Cream', 'cream', 'No parabens. With retinyl palmitate.'),
    p('Retinol-Free Night Cream', 'cream', 'No parabens. With retinyl palmitate.'),
    // "free" that is not this claim, with or without punctuation
    p('Retinol Free Shipping Night Serum', 'serum'), p('Retinol: Free Your Skin Night Serum', 'serum'),
    // only the raw INCI names it
    p('Night Cream', 'cream', '', { inci: 'Aqua, Glycerin, 1.0% Retinol' }),
    // a prescription brand names a retinoid product; Differin does unless the product shows it is not one
    p('Differin Gel', 'gel'), p('Tazorac Cream 0.1%', 'cream'), p('Epiduo Forte Gel', 'gel'), p('Aklief Cream', 'cream'),
    p('Altreno Lotion', 'lotion'), p('Roaccutane Lip Balm', 'balm'),
    // vitamin A fails closed: every topical form, and a topical title whatever its category
    p('Vitamin A Facial Capsules', 'serum capsules'), p('Vitamin A Skin Oil', 'oil'), p('Vitamin A Night Drops', 'drops'),
    p('Vitamin A Body Butter', 'body butter'), p('Vitamin A Smoothing Primer', 'primer'), p('Vitamin A Peel Pads', 'pads'),
    p('Vitamin A Face Mist', 'mist'), p('Vitamin A Face Ointment (anti-aging)', 'ointment'), p('Vitamin A Ointment', 'ointment'),
    p('Night Cream', 'Health/Supplements', 'With vitamin A.'), p('Vitamin A Concentrate', ''), p('Vitamin A Booster', ''),
    p('Vitamin A Eye Patches', 'patches'), p('Vitamin A Balm Stick', 'stick'), p('Crème à la vitamine A', 'crème'),
    p('Vitamins A, C & E Night Cream', 'cream'), p('Differin Gel + Moisturizer Kit', 'kit'),
    // a brand next to a preposition is still a name unless an accessory noun follows it
    p('Acne Gel for Adults Epiduo Forte', 'gel'), p('Prescription Cream for Acne: Tazorac 0.1%', 'cream'),
    p('Prescription Acne Cream — Not for use during pregnancy: Tazorac 0.1%', 'cream'),
    p("Epiduo Users' Choice Acne Gel", 'gel'), p('Tazorac Safe Strength 0.05% Cream', 'cream'),
    p('Acne Gel for Adults Epiduo Treatment', 'gel'), p('Moisturizer for Accutane', 'moisturizer'),
    // a hyphenated accessory never clears a spaced name beside it
    p('Tazorac-Safe Tazorac Safe Cream', 'cream'), p('Accutane-Safe Lip Balm with Tazorac Safe Strength 0.05% Cream', 'balm'),
    // the brand field alone names it
    p('Acne Gel 0.1%', 'gel', '', { brand: 'Differin' }),
    // a warning in the description never makes Differin something else
    p('Differin Gel', 'gel', 'Do not use with benzoyl peroxide products.'), p('Differin Gel', 'gel', 'Avoid salicylic acid while using.'),
    p('Differin Acne Kit', 'kit', 'Includes Differin Gel and a cleanser with benzoyl peroxide.'),
    // nor does benzoyl peroxide / salicylic acid named as absent
    // a Differin gel always; another form when the other active is named as absent
    ...['BPO-free formula', 'Salicylic-Free', 'no benzoyl peroxide', 'without salicylic acid', 'salicylic acid free',
      'salicylic-acid-free', '0% Benzoyl Peroxide', 'zero BPO', 'free of benzoyl peroxide', '(not BPO)', '0% salicylic acid',
    ].flatMap((absent) => [p(`Differin Gel, ${absent}`, 'gel'), p(`Differin Spot Treatment, ${absent}`, 'treatment')]),
    p('Differin Benzoyl Peroxide 5% Acne Spot Treatment Gel', 'treatment'),
    // a brand only in a URL or a domain
    p('Acne Gel 0.1%', 'gel', '', { destination_url: 'https://shop.invalid/products/epiduo-forte' }),
    p('Acne Cream 0.05%', 'cream', '', { external_domain: 'tazorac.invalid' }),
    // nor makes vitamin A a protectant; A&D needs its protectant word in what the product is
    p('Vitamin A Night Cream', 'cream', 'Do not apply to nipples or the diaper area.'),
    p('Vitamin A Repair Cream', 'cream', 'Skin protectant, anti-aging.'), p('Vitamins A & D Anti-Aging Night Cream', 'cream'),
    p('Vitamins A & D Night Cream', 'cream', 'Not for the diaper area.'),
    p('Nipple Balm with Vitamin A', 'balm'), p('Vitamin A Diaper Area Barrier Cream', 'cream'),
    p('Vitamin A&D Anti-Aging Face Ointment', 'ointment'),
    // directions to apply it make capsules topical
    p('Vitamin A Capsules 10000 IU', '', 'Twist open and apply to face at night.'),
  ];
  for (const item of retinoids) assert.equal(beautyProductIsRetinoidForSafety(item), true, `${item.title} | ${item.description}`);
  const notRetinoids = [
    p('Prenatal Multivitamin with Vitamin A', 'Supplements'), p('Cod Liver Oil Softgels, Vitamin A & D', 'Health'),
    p('Vitamin A&D Ointment', 'Skin Protectant'), p('Prenatal Vitamins', 'Vitamins', 'Vitamin A (as beta carotene), folate'),
    p('Beta Carotene Provitamin A Face Oil', 'face oil'), p('Vita Coco Hydrating Body Lotion', 'lotion'),
    p('Differin Daily Deep Cleanser', 'cleanser', 'Benzoyl peroxide 5% cleanser'), p('Differin Oil Absorbing Moisturizer SPF 30', 'moisturizer'),
    p('Lip Repair Balm for Accutane Users', 'lip balm'), p('Accutane-Safe Lip Balm', 'lip balm'),
    p('Moisturizer During Accutane Treatment', 'moisturizer'),
    p('A and D Diaper Rash Ointment', 'baby'), p('Vitamin A & D Ointment', 'first aid'),
    p('Cod Liver Oil Softgels with Vitamin A', 'health'), p('Vitamin A 25000 IU', ''), p('Daily Vitamins with Vitamin A', ''),
    p('Differin Benzoyl Peroxide 5% Acne Spot Treatment', 'treatment'), p('Differin Acne Wash with Salicylic Acid', 'cleanser'),
    // a supplement's description about skin or night is not a direction to apply it
    p('Vitamin A Softgels', 'supplements', 'Supports healthy skin and vision.'),
    p('Vitamin A 10000 IU Softgels', 'supplements', 'Take two softgels at night with food.'),
    p('Beauty Gummies with Vitamin A', 'supplements', 'For glowing facial skin from within.'),
    p('Vitamin A Free Moisturizer', 'moisturizer'), p('不含视黄醛的保湿面霜', 'cream'), p('レチナールフリー クリーム', 'cream'),
    p('ไม่มีเรตินอล ครีม', 'cream'), p('Night Cream', 'cream', 'Retinol-free formula.'),
    p('Hair, Skin & Nails Gummies with Vitamin A', 'Skin Care Supplements'), p('Vitamin A 10000 IU', 'Vitamins'),
    p('Retinol Alternative Skin Gummies', 'Supplements', 'With vitamin A.'), p('Pro-Vitamin A Face Oil', 'face oil'),
    p('Night Cream with Vitamin A (as Beta Carotene)', 'cream'), p('Vitamin ACE Body Lotion', 'lotion'),
  ];
  for (const item of notRetinoids) assert.equal(beautyProductIsRetinoidForSafety(item), false, `${item.title} | ${item.description}`);
});

test('product reading: a flood of unterminated HTML comments is read in linear time', () => {
  const flood = {
    // no retinoid in it, so both product readings run in full
    product_id: 'flood', title: 'Night Serum', description: 'Night serum.', ingredients: 'water, glycerin',
    tags: Array.from({ length: 20 }, () => '<!--'.repeat(5000)),
  };
  beautyProductIsRetinoidForSafety(flood); // warm
  const started = process.hrtime.bigint();
  assert.equal(beautyProductIsRetinoidForSafety(flood), false);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 200);
});

test('product reading: a stand-in phrase never strips a retinoid named in the next field', () => {
  const cases = [
    { title: 'Retinol Alternative Night Cream', actives: ['Fragrance 0%'], key_ingredients: ['Retinol 0.1%', 'Bakuchiol'] },
    { title: 'Retinol Alternative Night Cream', actives: ['Parabens: without'], key_ingredients: ['Retinol'] },
    { title: 'Bakuchiol Retinol Alternative Serum', active_ingredients: 'Bakuchiol, Retinol', actives: 'Alternatives: rosehip oil' },
    { title: 'Retinol Alternative Night Cream', active_ingredients: ['Fragrance 0%'], key_ingredients: ['Retinol 0.1%'] },
  ];
  for (const fields of cases) {
    assert.equal(beautyProductIsRetinoidForSafety({ product_id: 'x', description: 'Night cream.', ...fields }), true, JSON.stringify(fields));
  }
  // a real stand-in product stays exempt
  assert.equal(beautyProductIsRetinoidForSafety({ product_id: 'y', title: 'Bakuchiol Retinol Alternative Serum', description: 'Night serum.', key_ingredients: ['Bakuchiol'] }), false);
});
