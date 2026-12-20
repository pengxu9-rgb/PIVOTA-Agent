'use strict';

const { revalidateCatalogHits, withdrawCatalogDocument } = require('../../src/services/catalogIndexAuthority');

const docId = 'sellable:one';
const index = 'authority-rehearsal';
const hit = {
  doc_id: docId, sellable_item_group_id:'one', source_refs:['m:a'], publish_state:'public',
  market:'US', market_state:'stated', availability_state:'available', default_offer_id:'o', price_min:12, price_max:12,
};
const row = {
  gid:'one', ref:'m:a', source_ref:'m:a', document_id:docId, product_key:'p', source_id:'s1',
  registered:true, merchant_id:'m', source_system:'products_cache',source_product_id:'a',
  source_domain:'fixture.example',platform:'shopify',sync_status:'live',last_seen_in_sync_at:new Date(),
  identity_status:'approved',live_read_enabled:true,review_required:false,identity_confidence:1,
  ms_merchant_id:'m',ms_platform:'shopify',ms_status:'active',ms_domain:'fixture.example',
  checked_at:new Date(),serving_eligible:true,
  trusted:true, granted:true, withdrawn:false, markets:['US',null,null,null],
  offers:[{
    offer_id:'o',currency:'USD',market:'US',payload_market:null,eligible:true,
    availability:'in_stock',inventory_quantity:1,price:12,
  }],
};
const read = (items,rows = [row],market = 'US') =>
  revalidateCatalogHits({items,market,run:async()=>({rows})});

describe('authority reads use the exact current group and no indexed payload', () => {
  test.each([
    ['oversized page',Array(25).fill(hit)],
    ['oversized scope',[{...hit,source_refs:Array.from({length:97},(_,i)=>'m:'+i)}]],
    ['duplicate document',[hit,hit]],
    ['empty scope',[{...hit,source_refs:[]}]],
    ['missing scope',[{...hit,source_refs:null}]],
    ['inconsistent group',[{...hit,sellable_item_group_id:'other'}]],
    ['partial membership',[{...hit,source_refs:['m:a','m:b']}]],
    ['duplicate ref',[{...hit,source_refs:['m:a','m:a']}]],
    ['retired',[{...hit,publish_state:'retired'}]],
    ['another market',[{...hit,market:'GB'}]],
    ['assumed market',[{...hit,market_state:'assumed'}]],
    ['unconfirmed price',[{...hit,price_min:10}]],
    ['retired offer',[{...hit,default_offer_id:'other'}]],
    ['unknown stock',[{...hit,availability_state:'unknown'}]],
  ])('rejects %s', async (_,items) => {
    await expect(read(items)).rejects.toThrow('authority');
  });

  test('rejects one invalid sibling and no source appears twice', async () => {
    const second = {
      ...row,ref:'m:A',source_ref:'m:A',product_key:'P',
      offers:[{...row.offers[0],offer_id:'O',price:14}],
    };
    const items = [{...hit,price_max:14,source_refs:['m:a','m:A']}];
    await expect(read(items,[second,row])).resolves.toEqual([{
      doc_id:docId,sellable_item_group_id:'one',market:'US',currency:'USD',
      availability_state:'available',price_min:12,price_max:14,default_offer_id:'o',
    }]);
    await expect(read(items,[row,{...second,withdrawn:true}])).rejects.toThrow('authority');
    await expect(read(items,[row,{...second,offers:row.offers}])).rejects.toThrow('authority');
    await expect(read(items,[row,row])).rejects.toThrow('authority');
    await expect(read(items,[row])).rejects.toThrow('authority');
  });

  test('a complete page is required and raw fields never escape', async () => {
    const extra = {...hit,doc_id:'sellable:two',sellable_item_group_id:'two',source_refs:['m:b']};
    await expect(read([hit,extra])).rejects.toThrow('authority');
    const result = await read([{...hit,advertised_price:1,secret:'ignored'}]);
    expect(result).toHaveLength(1);
    expect(result[0]).not.toHaveProperty('advertised_price');
    expect(result[0]).not.toHaveProperty('secret');
  });
});

const existing = {
  found:true, _id:docId, _index:index, _seq_no:5, _primary_term:3, _source:hit,
};
const successful = {
  _index:index, _id:docId, status:200, result:'updated', _seq_no:6, _primary_term:3,
  _shards:{successful:1,failed:0},
};
const config = {
  base_url:'https://127.0.0.1:9200', index_name:index, api_key:'synthetic', drain_only:true,
};

function setup({prior = existing, receipt = successful, rows = [{...row,withdrawn:true}]} = {}) {
  const post = jest.fn()
    .mockResolvedValueOnce({status:200,data:{docs:[prior]}})
    .mockResolvedValueOnce({status:200,data:{errors:false,items:[{index:receipt}]}});
  const run = jest.fn(async()=>({rows}));
  const start = (overrides={})=>withdrawCatalogDocument({
    docId,sourceRefs:hit.source_refs,seqNo:5,primaryTerm:3,config,httpClient:{post},
    withSnapshot:fn=>fn(run),...overrides,
  });
  return {start,post,run};
}

describe('withdrawal scope, compare-and-swap and ambiguity', () => {
  test.each([
    {seqNo:-1}, {primaryTerm:0}, {sourceRefs:[]}, {sourceRefs:['m:a','m:a']},
    {config:{...config,drain_only:false}},
    {config:{...config,base_url:'https://example.invalid:9200'}},
    {config:{...config,index_name:'catalog_public'}},
    {config:{...config,index_name:'staging/*'}},
  ])('invalid scope makes zero requests %#', async overrides => {
    const {start,post}=setup();
    await expect(start(overrides)).rejects.toThrow('authority');
    expect(post).not.toHaveBeenCalled();
  });

  test.each([
    {_seq_no:6}, {_primary_term:2}, {_index:'alias'}, {_id:'wrong'},
    {found:false}, {error:'ambiguous'}, {_source:{...hit,publish_state:'retired'}},
    {_source:{...hit,source_refs:['m:b']}}, {_source:{...hit,source_refs:['m:a','m:b']}},
  ])('changed or ambiguous remote version cannot be retired %#', async delta => {
    const {start,post,run}=setup({prior:{...existing,...delta}});
    await expect(start()).rejects.toThrow('authority');
    expect(run).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('a partially revoked group cannot authorize a broad tombstone', async () => {
    const sourceRefs = ['m:a','m:b'];
    const {start,post}=setup({
      prior:{...existing,_source:{...hit,source_refs:sourceRefs}},
      rows:[{...row,withdrawn:true},{...row,product_key:'p2',ref:'m:b',source_ref:'m:b'}],
    });
    await expect(start({sourceRefs})).rejects.toThrow('authority');
    expect(post).toHaveBeenCalledTimes(1);
  });

  test.each([
    {status:409}, {_index:'alias'}, {_id:'wrong'}, {_seq_no:5}, {_primary_term:1},
    {error:{}}, {result:'noop'}, {_shards:{successful:0,failed:0}}, {_shards:{successful:1,failed:1}},
  ])('a missing or malformed receipt cannot succeed %#', async delta => {
    const {start,post}=setup({receipt:{...successful,...delta}});
    await expect(start()).rejects.toThrow('authority');
    expect(post).toHaveBeenCalledTimes(2);
  });

  test('lost receipt is ambiguous and never retried', async () => {
    const {start,post}=setup();
    post.mockReset().mockResolvedValueOnce({status:200,data:{docs:[existing]}})
      .mockRejectedValueOnce(new Error('withheld fixture'));
    await expect(start()).rejects.toThrow('Reconcile');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][2]).toMatchObject({maxRedirects:0,proxy:false,timeout:2000});
  });
});

describe('non-exhaustive authority results require an explicit partial-aware caller', () => {
  const { revalidateCatalogPage } = require('../../src/services/catalogIndexAuthority');
  const second = { ...row, gid: 'other', ref: 'm:b', source_ref: 'm:b', document_id: 'sellable:other',
    product_key: 'other', offers: [{ ...row.offers[0], offer_id: 'other' }] };
  const other = { ...hit, doc_id: 'sellable:other', sellable_item_group_id: 'other',
    source_refs: ['m:b'], default_offer_id: 'other' };
  const readPage = (items, rows) => revalidateCatalogPage({ items, market: 'US', run: async () => ({ rows }) });

  test('only the stale item is withheld, the page is explicitly partial, and the strict oracle still rejects', async () => {
    const stale = { ...other, price_min: 1 };
    await expect(readPage([stale, hit], [row, second])).resolves.toMatchObject({
      partial: true, withheld: 1, items: [{ doc_id: hit.doc_id }],
    });
    await expect(read([stale, hit], [row, second])).rejects.toThrow('authority');
    await expect(readPage([stale], [second])).resolves.toEqual({ items: [], partial: true, withheld: 1 });
  });

  test('missing identities, duplicate offers or a failed SQL operation are not per-item failures', async () => {
    const items = [hit, other];
    await expect(readPage(items, [row])).rejects.toThrow('authority');
    await expect(readPage(items, [row, { ...second, offers: row.offers }])).rejects.toThrow('authority');
    await expect(revalidateCatalogPage({ items, market: 'US', run: async () => { throw new Error('offline'); } }))
      .rejects.toThrow('offline');
  });
});
