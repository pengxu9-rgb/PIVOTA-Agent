'use strict';

// Local optional retrieval supplement. No supplier reads, enrollment or fallback.
// The process operator supplies trusted pins, never a request or the feed itself.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {createReviewedSkuLookup} = require('./catalogSkuPipeline');
const cache = new WeakMap();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const id = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(s);
const FIXTURE = '9cecb387d4683d00666443c76428105e5115eaa100975e7f964ef29215309e94';
const LIMIT = 64 * 1024 * 1024;
const check = ok => { if (!ok) throw new TypeError('reviewed SKU feed unavailable'); };

function config(env) {
  const mode = env.MERCHPAZ_REVIEWED_SKU_MODE;
  if (mode !== 'search-v1' && mode !== 'fixture-v1') return;
  const fixture = mode === 'fixture-v1';
  const file = env.MERCHPAZ_REVIEWED_SKU_FILE;
  const digest = env.MERCHPAZ_REVIEWED_SKU_SHA256;
  const revision = env.MERCHPAZ_REVIEWED_SKU_REVISION;
  const review = env.MERCHPAZ_REVIEWED_SKU_REVIEW_ID;
  if (fixture && (process.env.NODE_ENV !== 'test' || env.NODE_ENV !== 'test')) return;
  if (!path.isAbsolute(file) || !id(revision) || !id(review) ||
      typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return;
  return {file,fixture,digest,revision,review,key:JSON.stringify([mode,file,digest,revision,review])};
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function stamp(stat) {
  check(stat.isFile() && stat.size > 0n && stat.size <= BigInt(LIMIT));
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
}
const version = file => stamp(fs.lstatSync(file,{bigint:true}));

function readBundle(cfg) {
  const fd = fs.openSync(cfg.file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const meta = fs.fstatSync(fd,{bigint:true});
    const initial = stamp(meta);
    const bytes = Buffer.alloc(Number(meta.size));
    let done = 0;
    while (done < bytes.length) {
      const n = fs.readSync(fd,bytes,done,bytes.length-done,null);
      check(n > 0);
      done += n;
    }
    check(version(cfg.file) === initial && sha(bytes) === cfg.digest);
    const raw = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
    const bundle = JSON.parse(raw);
    // Compact, round-tripping JSON only. Reject duplicate keys and lossy decoding.
    check(JSON.stringify(bundle) === raw);
    return {bundle:freeze(bundle),initial};
  } finally {
    fs.closeSync(fd);
  }
}

function exact(o,names) {
  check(o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === names.length &&
    names.every(k=>Object.hasOwn(o,k)));
}

function build(env,cfg) {
  const {bundle,initial} = readBundle(cfg);
  exact(bundle,['version','issued_at','expires_at','payload']);
  const {version:format,issued_at:start,expires_at:end,payload} = bundle;
  exact(payload,['review','canonical','translations','validation','facts']);
  const {review,canonical,translations,validation,facts} = payload;
  const scope = review.authority;
  check(Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end > start &&
    cfg.review === review.review_id && cfg.revision === scope.revision);
  if (cfg.fixture) {
    // Only the immutable P0-86 simulation uses a virtual evaluation time.
    check(format === 'p0-86-fixture-v1' && end-start <= 3600000 && sha(JSON.stringify(payload)) === FIXTURE);
  } else {
    check(format === 'reviewed-search-v1' && !/^(?:synthetic|fixture|offline)(?:[_.:-]|$)/i.test(cfg.revision) &&
      !/^(?:synthetic|fixture|offline)(?:[_.:-]|$)/i.test(cfg.review) &&
      scope.merchant_id !== 'merch_x79' && typeof review.store_host === 'string' &&
      !/(?:^|\.)(?:example|test|invalid|localhost|example\.(?:com|net|org))$/i.test(review.store_host) &&
      review.store_host.includes('.') && !review.store_host.endsWith('.'));
  }
  let retired = false;
  const live = () => {
    if (retired) return false;
    try {
      const t = Date.now();
      if (Number.isSafeInteger(t) && t >= start && t < end &&
          config(env)?.key === cfg.key && version(cfg.file) === initial &&
          (cfg.fixture || [scope,validation,facts].every(a=>t >= a.valid_from && t < a.expires_at))) return true;
    } catch { /* Unexpected access changes are revocation. */ }
    retired = true;
    return false;
  };
  check(live());
  // These callbacks are consulted again when SQL returns. A captured lookup
  // or already selected entry cannot outlive a replaced or withdrawn feed.
  const lookup = createReviewedSkuLookup({
    canonical, translations, readApproval:()=>live()?review:null,
    readValidation:()=>live()?validation:null, readSkuFacts:()=>live()?facts:null,
    ...(cfg.fixture ? {now:()=>1500} : {searchReviewId:cfg.review}),
  });
  check(live());
  return {lookup,live,key:cfg.key,retire:()=>{retired=true;}};
}

function getReviewedSkuLookup(env=process.env) {
  const prior = cache.get(env);
  try {
    const cfg = config(env);
    if (prior && prior.key === cfg?.key) return prior.live() ? prior.lookup : undefined;
    prior?.retire();
    if (!cfg) return;
    const entry = build(env,cfg);
    cache.set(env,entry);
    return entry.lookup;
  } catch {
    prior?.retire();
    return undefined;
  }
}

module.exports = {getReviewedSkuLookup};
