#!/usr/bin/env node
'use strict';
/**
 * The checkout-measure Cloud Run job (live total check P0, probe P). One-off, run by a reviewed kit.
 *
 *   node scripts/run_checkout_measure.js --plan     # prints the plan, opens no browser, no gate needed
 *   node scripts/run_checkout_measure.js            # runs each target once
 *
 * Environment (the kit sets it; nothing else is read):
 *   CHECKOUT_MEASURE_ENABLED     1/true/yes/on, or the job prints CHECKOUT_MEASURE_DISABLED and exits 0.
 *   CHECKOUT_MEASURE_MODE        dry_run (record every non-GET request key) or measure (allowlist only).
 *   CHECKOUT_MEASURE_TARGETS     JSON [{"label": "S1", "url": "https://..."}], at most MAX_TARGETS.
 *                                The label is a short token; the URL is the store's checkout link.
 *   CHECKOUT_MEASURE_ADDRESS     JSON {"country","state","postcode","city"[,"address_1"]}: a TEST
 *                                location, never a buyer's. Never printed.
 *   CHECKOUT_MEASURE_ALLOWLIST   measure mode: JSON {"<label>": ["<key>", ...]} from that label's dry run.
 *
 * Output: CHECKOUT_MEASURE_PLAN, one CHECKOUT_MEASURE_RESULT per target, CHECKOUT_MEASURE_DONE.
 * Exit 0 when the run finished, 2 on bad input.
 */

const { allowlistKeyRefusal, createCheckoutMeasure, MODES, targetRefusal } = require('../src/services/checkoutMeasure');

const MAX_TARGETS = 4;
const TARGET_GAP_MS = 60_000;
const LABEL = /^[A-Za-z0-9_-]{1,16}$/;
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const ADDRESS_KEYS = new Set(['country', 'state', 'postcode', 'city', 'address_1']);

class InputError extends Error {}

function parseJson(raw, name) {
  try { return JSON.parse(String(raw || '')); } catch { throw new InputError(`${name} is not JSON`); }
}

function readTargets(raw) {
  const data = parseJson(raw, 'CHECKOUT_MEASURE_TARGETS');
  if (!Array.isArray(data) || data.length < 1 || data.length > MAX_TARGETS) throw new InputError(`CHECKOUT_MEASURE_TARGETS lists 1..${MAX_TARGETS}`);
  const seen = new Set();
  return data.map((t) => {
    if (!t || typeof t !== 'object' || Object.keys(t).sort().join() !== 'label,url') throw new InputError('each target is exactly {label, url}');
    if (!LABEL.test(t.label) || seen.has(t.label)) throw new InputError('target label bad or repeated');
    let u;
    try { u = new URL(t.url); } catch { throw new InputError('target url unparseable'); }
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) throw new InputError('target url must be plain https');
    if (targetRefusal(u)) throw new InputError(`target ${t.label} is not a plain product link (${targetRefusal(u)})`);
    seen.add(t.label);
    return { label: t.label, url: u.toString() };
  });
}

function readAddress(raw) {
  const data = parseJson(raw, 'CHECKOUT_MEASURE_ADDRESS');
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.keys(data).every((k) => ADDRESS_KEYS.has(k))) throw new InputError('address holds only country, state, postcode, city, address_1');
  if (!/^[A-Z]{2}$/.test(data.country || '')) throw new InputError('address country is 2 capital letters');
  for (const k of ['state', 'postcode', 'city']) if (typeof data[k] !== 'string' || !data[k].trim()) throw new InputError(`address ${k} missing`);
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]));
}

function readMode(raw) {
  const mode = String(raw || '').trim();
  if (!MODES.includes(mode)) throw new InputError(`CHECKOUT_MEASURE_MODE is one of ${MODES.join(', ')}`);
  return mode;
}

function readAllowlist(raw, mode, targets) {
  if (mode !== 'measure') return {};
  const data = parseJson(raw, 'CHECKOUT_MEASURE_ALLOWLIST');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new InputError('allowlist is an object by label');
  for (const t of targets) {
    const keys = data[t.label];
    if (!Array.isArray(keys) || !keys.length || !keys.every((k) => typeof k === 'string' && k.length <= 600)) throw new InputError(`allowlist for ${t.label} missing or empty`);
    const bad = keys.find((k) => allowlistKeyRefusal(k) !== null);
    if (bad !== undefined) throw new InputError(`allowlist for ${t.label} holds a refused key (${allowlistKeyRefusal(bad)})`);
  }
  return data;
}

function emit(out, tag, payload) {
  out(`${tag} ${JSON.stringify(payload)}`);
}

async function main({ argv = process.argv.slice(2), env = process.env, out = console.log, err = console.error, measurer, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let targets; let address; let mode; let allowlist;
  try {
    targets = readTargets(env.CHECKOUT_MEASURE_TARGETS);
    address = readAddress(env.CHECKOUT_MEASURE_ADDRESS);
    mode = readMode(env.CHECKOUT_MEASURE_MODE);
    allowlist = readAllowlist(env.CHECKOUT_MEASURE_ALLOWLIST, mode, targets);
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    err(`CHECKOUT_MEASURE_INPUT_ERROR ${e.message}`);
    return 2;
  }
  emit(out, 'CHECKOUT_MEASURE_PLAN', { mode, targets: targets.map((t) => ({ label: t.label, host: new URL(t.url).hostname })), allowlist_keys: Object.fromEntries(Object.entries(allowlist).map(([k, v]) => [k, v.length])) });
  if (argv.includes('--plan')) return 0;
  if (!TRUTHY.has(String(env.CHECKOUT_MEASURE_ENABLED || '').trim().toLowerCase())) {
    out('CHECKOUT_MEASURE_DISABLED');
    return 0;
  }
  const runner = measurer || createCheckoutMeasure({ playwright: require('playwright') });
  let finished = 0; let blocked = 0;
  for (const [i, t] of targets.entries()) {
    if (i) await sleep(TARGET_GAP_MS);
    const result = await runner.measure({ url: t.url, address, mode, allowlist: allowlist[t.label] || [] });
    if (result.code === null) finished += 1;
    if (result.code === 'blocked_request') blocked += 1;
    emit(out, 'CHECKOUT_MEASURE_RESULT', { label: t.label, ...result });
  }
  emit(out, 'CHECKOUT_MEASURE_DONE', { targets: targets.length, finished, blocked });
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch(() => { console.error('CHECKOUT_MEASURE_UNHANDLED'); process.exitCode = 1; });
}

module.exports = { main, readAddress, readAllowlist, readMode, readTargets, MAX_TARGETS, TARGET_GAP_MS };
