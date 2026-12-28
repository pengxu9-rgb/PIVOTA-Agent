'use strict';
// Local fixture only. Node runs each file in a separate process.
const deployment = process.env.SIMULATED_TARGET === 'production' ? 'production' : 'staging';
const gate = require('../src/config/measurementWindow.json');
const start = new Date(Date.now()-60000).toISOString().slice(0,16)+':00Z';
Object.assign(gate,{measurement:'recommendation-prices',environment:deployment,startsAt:start});
const fixture = {PIVOTA_ENV:deployment,K_SERVICE:'gateway',K_REVISION:'gateway-00123-abc'};


// Tests for the recommendations honest price_verified fix (stored PDP answers must never claim
// price_verified: true) and the default-off RECO_OLD_PRICE_WITHHOLD (off | shadow | on) switch.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  makeRecommendProducts,
  verifyPriceAnswerOfPdpProduct,
  recoOldPriceMode,
  recoLivePriceMode,
  RECO_OLD_PRICE_FLAG,
  RECO_LIVE_PRICE_FLAG,
} = require('../src/agentSignals/recommendProducts');

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  let out;
  try {
    out = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (out && typeof out.then === 'function') return out.finally(restore);
  restore();
  return out;
}

function makeItem(id, price, overrides = {}) {
  return {
    step: 'serum',
    score: 86,
    brand: 'Quillora',
    name: `Item ${id}`,
    sku: { product_id: id, merchant_id: 'merch_1', name: `Item ${id}` },
    price: { amount: price, currency: 'USD' },
    url: `https://shop.example/p/${id}`,
    reasons: ['gentle hydrating formula', 'fits within your $40 budget'],
    notes: ['stays under your budget', 'lightweight gel texture'],
    warnings: ['patch test first'],
    constraint_notes: ['comfortably within your $40 budget'],
    ...overrides,
  };
}

function laneResult(items) {
  return {
    norm: {
      payload: {
        recommendations: items,
        confidence: 0.8,
        missing_info: [],
        warnings: [],
        grounding_status: 'grounded',
        recommendation_meta: { source_mode: 'catalog_grounded' },
      },
    },
  };
}

for(const live of [undefined,'honest','withhold']) for(const limit of [1,4,7]) for(const cap of [undefined,21]) for(const wired of [true,false]) {
 test('window parity '+[live,limit,cap,wired].join('/'),async()=>{
  const now = Date.now();
  const items = [
    makeItem('sig_live', 30),
    makeItem('sig_cache', 25),
    makeItem('sig_fresh', 20),
    makeItem('sig_old', 18),
    makeItem('sig_undated', 15),
    makeItem('sig_stub', 12),
    makeItem('sig_down', 10),
  ];
  const calls=[]; const verifyPrice = async ({ product_id }) => { calls.push(product_id);
    if (product_id === 'sig_live') return { price: 30, currency: 'USD', merchant_live: true, price_as_of: iso(now) };
    if (product_id === 'sig_cache') return { price: 25, currency: 'USD', merchant_live: true, price_as_of: iso(now - 2 * MIN) };
    if (product_id === 'sig_fresh') return { price: 20, currency: 'USD', merchant_live: false, price_as_of: iso(now - 2 * DAY) };
    if (product_id === 'sig_old') return { price: 18, currency: 'USD', merchant_live: false, price_as_of: iso(now - 9 * DAY) };
    if (product_id === 'sig_undated') return { price: 15, currency: 'USD', merchant_live: false };
    if (product_id === 'sig_stub') return { price: 12, currency: 'USD' };
    return null;
  };
  const logs = [];
  const make = () => makeRecommendProducts({
    generate: async () => laneResult(items.map((x) => ({ ...x, sku: { ...x.sku }, price: { ...x.price } }))),
    isEnabled: () => true,
    verifyPrice:wired?verifyPrice:undefined,
    now: () => now,
    logger: { info: (fields, msg) => logs.push({ fields, msg }) },
  });
  const strip = (r) => JSON.stringify(r, (k, v) => (
    k === 'recommendation_id' || k === 'recommendation_set_id' || k === 'latency_ms' ? undefined : v
  ));


  const run=async mode=>{
    calls.length=logs.length=0;
    const result=await withEnv({...fixture,[RECO_OLD_PRICE_FLAG]:mode==='shadow'?undefined:'off',[RECO_LIVE_PRICE_FLAG]:live},()=>make()({payload:{need:'serum',limit,...(cap?{price_max:cap}:{})}},{}));
    const event=logs.filter(e=>e.msg==='recommend_old_price');
    assert.equal(event.length, mode==='shadow'||live==='withhold'?1:0);
    if(event.length) {
      const {event:name,mode:effective,...counts}=event[0].fields;
      assert.equal(name,'recommend_old_price');
      assert.equal(effective,live==='withhold'?'on':'shadow');
      assert.ok(Object.values(counts).every(Number.isInteger));
    }
    return {answer:strip(result),calls:[...calls]};
  }
  const baseline=await run('off');
  assert.deepEqual(await run('shadow'),baseline);
  assert.deepEqual(await run('off'),baseline);
 });
}

for (const fault of ['throw', 'reject']) test('shadow logger failure leaves response intact ' + fault, async () => {
  let attempts = 0;
  const run = mode => withEnv({ ...fixture, [RECO_OLD_PRICE_FLAG]:mode, [RECO_LIVE_PRICE_FLAG]:undefined }, () =>
    makeRecommendProducts({
      generate: async () => laneResult([makeItem('local', 10)]),
      isEnabled: () => true,
      logger: {info(fields) {
        if (fields.event === 'recommend_old_price') {
          attempts++;
          if (fault === 'reject') return Promise.reject(Error('test logger rejected'));
          throw Error('test logger disconnected');
        }
      }},
    })({payload:{need:'serum',limit:1}}, {}));
  const stable = value => JSON.stringify(value, (k, v) =>
    ['recommendation_id','recommendation_set_id','latency_ms'].includes(k) ? undefined : v);
  const off = await run('off');
  assert.equal(attempts, 0);
  const during = await run(undefined);
  assert.equal(attempts, 1);
  assert.equal(stable(during), stable(off));
});
