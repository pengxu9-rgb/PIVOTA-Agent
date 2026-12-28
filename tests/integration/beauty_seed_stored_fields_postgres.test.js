'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { randomBytes } = require('node:crypto');
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const migration = fs.readFileSync(path.join(__dirname, '../../src/db/migrations/069_eps_beauty_recall_fields.sql'), 'utf8');

(url ? describe : describe.skip)('beauty seed field projection on PostgreSQL', () => {
  const env = process.env;
  let client;
  beforeAll(async () => {
    if (!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)) throw Error('Local PostgreSQL only');
    client = new Client({connectionString:url});
    await client.connect();
    const schema = 'seed_fields_' + randomBytes(8).toString('hex');
    await client.query('BEGIN');
    await client.query('CREATE SCHEMA ' + schema);
    await client.query('SET LOCAL search_path TO ' + schema);
    await client.query('CREATE TABLE external_product_seeds(id int PRIMARY KEY, title text, domain text, seed_data jsonb)');
    await client.query("INSERT INTO external_product_seeds VALUES (1,'Old','example.test',NULL)");
    await client.query(migration);
    await client.query(migration);
    const doc = {brand:'Brand',vendor:'Vendor',title:'Title',category:'Category',product_type:'Type',
      snapshot:{brand:'Maker',title:'Label',category:'Class'},
      derived:{recall:{brand_name:'Supplier',retrieval_title:'Name',retrieval_summary:'Summary',category:'Kind',
        ingredient_tokens:['Niacinamide'],alias_tokens:['Alias']}}};
    await client.query("INSERT INTO external_product_seeds VALUES (2,'Parent','example.test',$1)",[doc]);
  });

  afterAll(async () => {
    try { if (client) await client.query('ROLLBACK'); } finally {
      await client?.end();
      process.env = env;
      jest.dontMock('../../src/db');
      jest.dontMock('../../src/auroraBff/routes');
      jest.resetModules();
    }
  });

  test.each([false,true])('the emitted predicate keeps literal field boundaries and active terms, active=%s', async active => {
    process.env = {...env,DATABASE_URL:url,PIVOT_BEAUTY_ACTIVE_AWARE_RECALL_ENABLED:String(active),
      FPM_BEAUTY_SEED_STORED_FIELDS:'1',FPM_BEAUTY_SEED_SINGLE_READ:'1'};
    jest.resetModules();
    const calls = [];
    jest.doMock('../../src/db',()=>({query:async (sql,params)=>{calls.push({sql,params});return {rows:[]};}}));
    jest.doMock('../../src/auroraBff/routes',()=>({mountAuroraBffRoutes:()=>{},__internal:{}}));
    const debug = require('../../src/server')._debug;
    const queryText = 'concealer medium warm';
    await debug.queryBeautyExternalSeedRowsFast({market:'US',queryText,intent:debug.inferBeautyMainlineIntent(queryText),limit:10});
    const sql = calls.find(c=>c.params[1]==='*').sql;
    const predicate = sql.slice(sql.indexOf('EXISTS (\n        SELECT 1 FROM unnest'), sql.lastIndexOf('ORDER BY')).trim().slice(0,-1);
    const binds = predicate.match(/\$\d+/g);
    const matches = async pattern => {
      const text = predicate.replace(/\$(\d+)/g,(_,n)=>'$'+(Number(n)-2));
      const data = await client.query('SELECT id FROM external_product_seeds WHERE '+text+' ORDER BY id',
        binds.map((_,i)=>i===0?'%'+pattern+'%':'%missing%'));
      return data.rows.map(r=>r.id);
    };
    for (const term of ['parent','brand','vendor','title','category','type','maker','label','class','supplier','name','summary','kind']) {
      expect(await matches(term)).toEqual([2]);
    }
    expect(await matches('example.test')).toEqual([1,2]);
    expect(await matches('old')).toEqual([1]);
    expect(await matches('brand%vendor')).toEqual([]);
    for (const term of ['niacinamide','alias']) expect(await matches(term)).toEqual(active?[2]:[]);
  });

  test('the maker prefilter uses the same precedence as the authoritative comparison',async()=>{
    const { SEED_OWN_BRAND_SQL } = require('../../src/services/seedSearchOfferScope');
    for (const doc of [
      {brand_name:'Top',brand:'Other',snapshot:{brand_name:'Snapshot'}},
      {brand_name:' ',snapshot:{brand_name:'Snap',vendor:'Other'}},
      {brand:'Other',snapshot:{brand:'Snap',vendor_name:'Vendor'}},
      {vendor_name:'Vendor',vendor:'Other'}, {derived:{recall:{brand:'Derived'}}}, {},
    ]) {
      const {rows}=await client.query(`UPDATE external_product_seeds SET seed_data=$1 WHERE id=2
        RETURNING beauty_recall_fields_v1[17] AS stored, ${SEED_OWN_BRAND_SQL} AS live`,[doc]);
      expect(rows[0].stored).toEqual(rows[0].live);
    }
  });

  test('backfill and subsequent writes recompute even when a writer supplies stale fields',async()=>{
    const run=async text=>(await client.query(text+' RETURNING beauty_recall_fields_v1 AS fields')).rows[0].fields;
    expect(await run('UPDATE external_product_seeds SET beauty_recall_fields_v1 = NULL WHERE id=1'))
      .toEqual(['old','example.test',...Array(15).fill('')]);
    const updated=await run(`UPDATE external_product_seeds SET title='New', domain=NULL,
      seed_data='{"vendor":"Revised"}', beauty_recall_fields_v1=ARRAY['stale'] WHERE id=1`);
    expect(updated).toEqual(['new','','','revised',...Array(12).fill(''),'Revised']);
  });
});
