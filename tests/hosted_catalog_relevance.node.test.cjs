const test = require('node:test');
const assert = require('node:assert/strict');

const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_RELEVANCE_SHADOW';
const agent = 'agent_12345678abcdef01';
const modules = Promise.all([
  import('../mcp-server/src/hostedCatalogRelevance.js'),
  import('../mcp-server/src/globalCatalogServeDoor.js'),
]);
const rows = (...titles) => Object.freeze(titles.map(title => Object.freeze({ title })));

test('lift one supported title, preserving sibling order and object identity', async () => {
  const [{ rankHostedSuggestions: rank }] = await modules;
  const input = rows('Cream blush', 'Peach gloss', 'Pink blusher', 'Peach cream blush', 'Cream Blush - Peach');
  const out = rank('peach cream blush', input);
  assert.deepEqual(out, [input[3], ...input.slice(0, 3), input[4]]);
  out.forEach(item => assert.ok(input.includes(item)));
  assert.equal(rank('peach cream blush', out), out);
  assert.equal(rank('peach cream blush', input.slice(0, 3)).length, 3);
  assert.equal(rank('ceramic coffee mug', rows('Mug', 'Ceramic Coffee Mugs'))[0].title, 'Ceramic Coffee Mugs');
});

test('absence of a literal title alone cannot suppress translations, abbreviations or measurements', async () => {
  const [{ rankHostedSuggestions: rank }] = await modules;
  const original = rows('Wireless Earbuds', 'Thermos', 'Bottles');
  for (const query of ['不锈钢保温杯', 'auriculares inalámbricos', 'SPF50', '250ml', '65W', '4K TV', '50x100cm',
    '9+ black trail shoes', 'serum 2.5%', 'earbuds without wires', 'speaker -red', ''])
    assert.equal(rank(query, original), original, query);
  const unicode = rows('Balm', 'CHAMPÚ REPARADOR');
  assert.equal(rank('champu\u0301 reparador', unicode)[0], unicode[1]);
  const accessory = rows('Headphones', 'Replacement Wireless Headphones Case', 'Wireless Headphones');
  assert.equal(rank('wireless headphones', accessory)[0], accessory[2]);
  const negated = rows('Oil', 'Serum without Vitamin C', 'Vitamin C Serum');
  assert.equal(rank('vitamin c serum', negated)[0], negated[2]);
});

test('one distinctive model needs whole-field evidence, never a URL, a substring, or a blend across fields', async () => {
  const [{ rankHostedSuggestions: rank }] = await modules;
  const q = 'ZXCV7455 laptop';
  const rejected = [
    { title: 'Laptop', product_url: 'https://example.com/products/ZXCV7455' },
    { title: 'Laptop ZXCV74550' }, { title: 'Laptop MYZXCV7455' },
    { title: 'ZXCV', brand: '7455', catalog_variants: [{title:'74'},{title:'55'}] },
    { title: 'Laptop', options_outside_limits: [{title:'ZXCV7455'}] }
  ];
  assert.deepEqual(rank(q, rejected), []);
  const visible = [{ title: 'Laptop ZXCV-7455' }, { title: 'Laptop', catalog_variants: [{title:'ZXCV 7455'}] }];
  assert.deepEqual(rank(q, [...rejected, ...visible]), visible);
  for (const key of ['matched_shopify_variant_id','observed_shopify_variant_id']) {
    const pinned = [{title:'Laptop',[key]:'id'}, ...visible];
    assert.equal(rank(q, pinned), pinned);
  }
});

test('empty, hostile, repeated or large input cannot escape the shadow', async () => {
  const [{ rankHostedSuggestions: rank, relevanceShadow }] = await modules;
  assert.deepEqual(relevanceShadow('ZYXQ9900', rows('Desk',' Chair')), { would_withhold:2,top_changed:true,entering_top_three:0 });
  assert.deepEqual(relevanceShadow('blue shoes', [{get title() { throw Error('not loggable'); }}]),{unavailable:true});
  const large = rows(...Array(21).fill('Hat'));
  assert.equal(rank('ZYXQ9900',large),large);
  const few = rows('Pink','Pink Bag');
  assert.equal(rank('pink pink bag',few),few);
});

test('adversarial probes: quantity, conflicting evidence, punctuation and the whole-list work bound', async () => {
  const [{ rankHostedSuggestions: rank, relevanceShadow: shadow }] = await modules;
  const original = rows('Ordinary catalog title');
  for (const q of ['usb-c-100w charger','cotton-100% shirts','vitamin-c-1000mg supplement',
    'size-100 kids clothes','resveratrol500mg capsules','iphone128gb','laptop no ZXCV7455']) {
    assert.equal(rank(q, original), original, q);
  }
  const code = 'Sony WH-1000XM5';
  const examples = rows('Sony WH–1000XM5', 'Sony WH-1000XM5 with case', 'Sony WH-1000XM5 - free shipping',
    'Sony WH-1000XM5-Pro', 'Sony WH-1000XM5.5', 'Incompatible with WH-1000XM5', 'Case for Sony WH-1000XM5');
  assert.deepEqual(rank(code,examples),examples.slice(0,3));
  assert.deepEqual(rank(code,[{title:'Adapter',brand:'WH-1000XM5'}]),[]);
  for (const [q,bad] of [['wireless headphones','Non-Wireless Headphones'],['wireless headphones','Wireless Headphones Case Black'],
    ['coffee maker','Filters for Coffee Maker'],['vitamin c serum','Vitamin C Free Serum']]) {
    const input=rows('Provider lead',bad);
    assert.equal(rank(q,input),input);
  }
  for(const title of ['\ufdfa'.repeat(220), 'a '.repeat(110), 'x'.repeat(500)]) {
    const many = Array.from({length:20},()=>({title, catalog_variants:rows(...Array(20).fill(title))}));
    assert.deepEqual(shadow(code,many),{skipped:true});
    assert.equal(rank(code,many),many);
  }
});

test('distinguish mixed reference numbers from hyphenated measurements and ordinary names', async () => {
  const [{ rankHostedSuggestions: rank }] = await modules;
  const other = rows('General desk fan', 'Desk fan HX-55507');
  for (const query of ['desk fan VX-72JK','model SR4-99A desk fan','MR18-ZQX']) {
    assert.deepEqual(rank(query,other),[],query);
  }
  for (const query of ['desk fan 120-mm','desk fan 120-watt','desk fan 3-in-1','desk fan silent-600',
    'desk fan QX2','fan 12v-24v','AC-120V fan','mini fan 240ml','AMOLED display 120Hz']) {
    assert.equal(rank(query,other),other,query);
  }
  const input=rows('Maker PT-H110 handheld', 'Maker PT D210 printer', 'Maker PT-D210VP set');
  assert.deepEqual(rank('Maker PT-D210',input),[input[1]]);
});

test('defer ambiguous word-number pairs and compound units to the provider', async () => {
  const [{ rankHostedSuggestions: rank }] = await modules;
  const original = rows('Generic product', 'Laptop ZXCV-7455');
  assert.deepEqual(rank('ZXCV7455 laptop', original), [original[1]]);
  // Full-title overlap can still promote it, but cannot drop the other row.
  assert.deepEqual(rank('ZXCV-7455 laptop', original), [original[1], original[0]]);
  for (const q of ['A4-80gsm paper', 'warm-3000K lamp',
    'assorted-12pack pens', 'SPF50-PA sunscreen', '12pcs-assorted clips']) {
    assert.equal(rank(q, original), original, q);
  }
});

async function exercise({ mode, direct = false, revoke = false, synthetic = false, deferred = false,
  failed = false, query = 'peach cream blush' } = {}) {
  const [, door] = await modules;
  const env = { MCP_CATALOG_OAUTH_TESTERS_ONLY:'1', SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS:agent,
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: direct ? agent : '', [flag]: mode };
  let live = true, sent = 0, clock = 100;
  const log = [];
  const own = { success:true, products:[{title:'Original'}], next_cursor:'same' };
  const products = ['Cream blush', 'Peach gloss', 'Pink blusher', 'Peach cream blush'].map((title,i) => ({
    title, id:'gid://shopify/Product/'+(i+1), variants: [{
      id:'gid://shopify/ProductVariant/'+(i+1), title, url:'https://shop.example.com/products/color-'+i,
      seller:{domain:'shop.example.com'}, price:{amount:1000,currency:'USD'}, availability:{available:true},
    }]
  }));
  const serve = door.createGlobalCatalogServe({
    env, now:()=>clock, log: { info: fields => log.push(fields) },
    search:async()=>{ sent++;if(failed) throw new Error('private');return products; },
  });
  const surface=door.globalCatalogServeSurface({
    tools:[], async callTool(){ clock+=5;if(revoke)live=false;return own; }
  },{serve, isSynthetic:()=>synthetic, invokeContext:()=>direct ? {auth_mode:'api_key',agent_id:agent}
    : {auth_mode:'mcp_oauth', hostedAgentId:()=>live?agent:null}});
  const result=await surface.callTool('search_catalog',{query,market:'US'}, {}, deferred ? {searchRows:new WeakMap()} : {});
  assert.equal(result.products,own.products);
  assert.equal(result.next_cursor,own.next_cursor);
  return { result, sent, log };
}

test('shadow opt-in logs only bounded comparisons on final hosted results and never changes the response', async () => {
  const off=await exercise();
  assert.equal(off.log[0].relevance_shadow,undefined);
  const on=await exercise({mode:'1'});
  assert.deepEqual(on.result,off.result);
  assert.equal(on.sent,1);
  assert.equal(on.result.shopify_catalog_results.length,4);
  assert.deepEqual(on.log[0].relevance_shadow,{would_withhold:0,top_changed:true,entering_top_three:1});
  assert.equal(on.log[0].primary_ready_ms,5);
  assert.equal(on.log[0].extra_wait_ms,0);
  assert.equal(on.log[0].projection_ms,0);
  assert.equal(on.log[0].relevance_shadow_ms,0);
  assert.equal((await exercise({mode:'1',deferred:true})).log[0].relevance_shadow,undefined);
  const error=(await exercise({mode:'1',failed:true})).log[0];
  assert.equal(error.primary_ready_ms,5);
  assert.equal(error.extra_wait_ms,0);
  assert.equal(error.relevance_shadow,undefined);
  const unsupported=await exercise({mode:'1',query:'cotton towel ZXCV879X'});
  assert.equal(unsupported.result.shopify_catalog_results.length,4);
  assert.equal(unsupported.log[0].relevance_shadow.would_withhold,4);
  assert.doesNotMatch(JSON.stringify(unsupported.log),/ZXCV|towel|blush|shop\.example|gid:\/\//i);
  for(const mode of ['true','shadow','0'])assert.equal((await exercise({mode})).log[0].relevance_shadow,undefined);
});

test('no direct, expired, synthetic or privacy-blocked requests enter the experiment', async () => {
  const direct=await exercise({mode:'1',direct:true});
  assert.equal(direct.sent,1);
  assert.equal(direct.log[0].relevance_shadow,undefined);
  assert.equal(direct.log[0].primary_ready_ms,undefined);
  for(const args of [{revoke:true},{synthetic:true},{query:'body lotion password: sample'}]){
    const {result,log,sent}=await exercise({mode:'1',...args});
    assert.equal(sent,args.revoke ? 1 : 0);
    assert.equal(result.shopify_catalog_results,undefined);
    assert.ok(log.every(row=>!row.relevance_shadow));
  }
});
