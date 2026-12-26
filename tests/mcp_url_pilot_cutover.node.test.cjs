'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {compare} = require('../scripts/url_pilot_cutover.cjs');
const {plan} = require('../scripts/agent_platforms.cjs');
const {propose} = require('../scripts/url_purchase_pilot.cjs');
const id = 'mcpc_url_' + 'e'.repeat(32);

function fixture(direct = false) {
  const web = {
    issuer:'https://api.pivota.cc', resource:'https://commerce.mcp.pivota.cc/mcp',
    primary:['mcpc_primary','primary'], clients:[['mcpc_review','agent2','REVIEW']],
    rollout:[['primary','chatgpt','pilot_open',50],['agent2','claude','review',20],
      ['partner','custom','pilot',30]], grants_hash:'0'.repeat(64),
  };
  const baseline = { web, gateway:structuredClone(web),
    keys:{primary:'1'.repeat(64),agent2:'2'.repeat(64),partner:'3'.repeat(64)},
    overrides:'{"agent:other":{"rpm":234}}', first_party:['legacy'], limits_mode:'observe', pilot_enforce:null };
  const candidate = structuredClone(baseline);
  const host = direct ? 'chance' : 'copilot';
  const addition = [host,'fresh',direct ? null : id,direct ? null : 'FRESH',12];
  for (const service of [candidate.web,candidate.gateway]) {
    service.rollout.push(['fresh',host,direct?'url_partner':'url_pilot',12]);
    if (!direct) service.clients.push([id,'fresh','FRESH']);
  }
  candidate.pilot_enforce = '1';
  candidate.keys.fresh = '4'.repeat(64);
  candidate.overrides = JSON.stringify({'agent:other':{rpm:234},
    [direct?'agent:fresh':'oauth:https://api.pivota.cc#'+id]:{rpm:12,concurrency:2}});
  return {baseline,candidate,addition,confirmed:{complete_inventory:true,credentials_verified:true,
    postgres_sync_verified:true,registration_verified:true,other_settings_unchanged:true,
    no_existing_grant_for_addition:true}};
}

test('an additive registration still needs independent review and emits no configuration', () => {
  for (const direct of [false,true]) {
    const f = fixture(direct);
    for (const mode of ['observe','enforce']) {
      f.baseline.limits_mode = f.candidate.limits_mode = mode;
      if (mode === 'enforce') f.candidate.pilot_enforce = null;
      const result = compare(f);
      assert.deepEqual(result,{status:'requires_operator_review',host:direct?'chance':'copilot',
        mode:direct?'url_partner':'url_pilot',existing_agents:3,grants_changed:false,settings_written:false});
    }
  }
});

test('hold first migration, collisions, missing confirmations and changes to any other caller', () => {
  for (const mutate of [
    f => {delete f.baseline.web.rollout;}, f => {f.baseline.gateway.rollout = f.baseline.web.rollout = [];},
    f => {f.candidate.web.rollout[1][2]='pilot_open';}, f => {f.candidate.gateway.clients=[];},
    f => {f.baseline.gateway.resource=f.baseline.web.resource='https://api.pivota.cc/ucp/mcp';},
    f => {f.candidate.keys.fresh=f.candidate.keys.primary;}, f => {f.candidate.keys.agent2='a'.repeat(64);},
    f => {f.candidate.keys.fresh='credential';}, f => {f.candidate.keys.another='5'.repeat(64);},
    f => {f.candidate.pilot_enforce=null;}, f => {f.candidate.limits_mode='enforce';},
    f => {f.candidate.first_party.push('fresh'); f.baseline.first_party.push('fresh');},
    f => {f.candidate.overrides=f.candidate.overrides.replace('234','235');},
    f => {f.candidate.overrides=f.candidate.overrides.replace('12','0');},
    f => {f.candidate.overrides=f.candidate.overrides.replace('"rpm":12','"rpm":0,"rpm":12');},
    f => {f.baseline.overrides=f.candidate.overrides;}, f => {f.addition[3]='REVIEW';},
    f => {f.addition[1]='primary';}, f => {f.addition[2]='mcpc_regular';},
    f => {f.addition[0]='chance';}, f => {f.addition[0]='perplexity';},
    f => {f.addition[4]=600;}, f => {f.unexpected='sensitive';},
    ...Object.keys(fixture().confirmed).map(k => f => {f.confirmed[k]=false;}),
    ...[s => {s.rollout.splice(2,1);}, s => {s.rollout[0][2]='review';}, s => {s.rollout[2][3]=2;},
      s => {s.rollout.push(['extra','chance','url_partner',12]);}, s => {s.primary[0]=id;},
      s => {s.clients[0][2]='FRESH';}, s => {s.grants_hash='7'.repeat(64);},
      s => {s.rollout[3][2]='pilot_open';}].map(fn => f => {fn(f.candidate.web); fn(f.candidate.gateway);}),
    f => {for (const s of [f.baseline,f.candidate]) for (const svc of [s.web,s.gateway]) svc.rollout[2][2]='url_partner';},
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(() => compare(f), undefined, String(mutate));
  }
});

test('discovery planner and new pilot planner cannot exchange clients, including primary', () => {
  const row = fixture().addition;
  const primary = ['chatgpt','main','mcpc_primary',null,12];
  assert.throws(() => plan([row]));
  assert.throws(() => propose([['perplexity','p'.repeat(65),id,'FRESH',12]], [primary]));
  assert.throws(() => propose([['chatgpt','new',id,null,12]],[primary]));
  assert.throws(() => propose([['claude','new','mcpc_url_123','FOO',12]],[primary]));
  assert.throws(() => propose([['gemini','new','mcpc_normal','FOO',12]],[primary]));
});

test('offline CLI rejects duplicate fields and never emits credentials', () => {
  const cli = input => spawnSync(process.execPath,['scripts/url_pilot_cutover.cjs'],{input,encoding:'utf8'});
  const source = JSON.stringify(fixture());
  const good = cli(source);
  assert.equal(good.status,0);
  assert.equal(good.stdout.includes(id),false);
  const bad = cli(source.replace('"confirmed":','"confirmed":"sensitive","confirmed":'));
  assert.equal(bad.status,1);
  assert.equal(bad.stdout,'');
  assert.ok(!bad.stderr.includes('sensitive'));
});
