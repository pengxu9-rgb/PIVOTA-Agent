#!/usr/bin/env node
'use strict';

// Offline preflight. No generation of review pins, uploads or catalog writes.
// Caller selects a trusted review file independently from the two feed files.
// A valid result says nothing about live authority, price or availability.
const fs = require('node:fs');
const {TextDecoder} = require('node:util');
const {createReviewedSkuLookup} = require('../src/services/catalogSkuPipeline');

function freezeReview(record) {
  if (record && typeof record === 'object') {
    for (const value of Object.values(record)) freezeReview(value);
    Object.freeze(record);
  }
  return record;
}

function load(file,seen) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    const identity = st.dev+'-'+st.ino;
    if (!st.isFile() || !st.size || st.size > 64*1024*1024 || seen.has(identity)) throw new TypeError();
    seen.add(identity);
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== st.size) throw new TypeError();
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } finally {
    fs.closeSync(fd);
  }
}

function preflight(files, now = Date.now) {
  if (files.length !== 4 && files.length !== 5) throw new TypeError();
  const seen = new Set();
  const approval = freezeReview(load(files[0],seen));
  const canonical = load(files[1],seen);
  const translations = load(files[2],seen);
  const validation = freezeReview(load(files[3],seen));
  const facts = files.length===5 ? freezeReview(load(files[4],seen)) : undefined;
  const readSkuFacts = files.length===5 ? ()=>facts : undefined;
  const lookup = createReviewedSkuLookup({readSkuFacts, readApproval:()=>approval, readValidation:()=>validation, canonical, translations, now});
  return {result:'offline_validation_only',...lookup.stats,validation:lookup.validation};
}

if (require.main === module) {
  try {
    const report = preflight(process.argv.slice(2));
    process.stdout.write(JSON.stringify(report)+'\n');
  } catch {
    process.stderr.write('SKU enrichment withheld. Check both independent reviews and both feeds.\n');
    process.exitCode = 1;
  }
}
module.exports = {preflight};
