'use strict';

/**
 * The repo is public: prod's and staging's Cloud Run project parts (the run.app URL hash and the GCP project
 * number) are never written in it. Compared by src/config/sandbox.js's salted scrypt digests, so neither this file
 * nor its failure output spells a value: a failure names the path and line only. The digests are a casual-reader
 * bar, not a secret: they do not hide the values. The values also remain in git history (no rewrite), so this
 * covers the current files only.
 *
 * Prod's and staging's private IPs are covered by the canonical-form scrub in partner_sandbox_config.node.test.cjs
 * (section 11). Tests that need a run.app host use a synthetic one (`web-abc123def4-uw.a.run.app`,
 * `web-987654321098.us-west1.run.app`); docs read the real URL with gcloud.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const sandbox = require('../src/config/sandbox');

const ROOT = path.resolve(__dirname, '..');
const RUN_APP_HOST = /(?<![a-z0-9-])([a-z0-9-]+)(?:\.[a-z0-9-]+)?\.run\.app/gi;
const PROJECT_NUMBER_CONTEXT = /projects\/([0-9]{6,})(?![0-9])|(?<![0-9])([0-9]{6,})-compute@|service-([0-9]{6,})@/g;

function makeFindings(refused) {
  const cache = new Map();
  const isRefused = (segment) => {
    if (!cache.has(segment)) cache.set(segment, refused.has(sandbox.projectPartDigest(segment)));
    return cache.get(segment);
  };
  /** [offset, kind] of every refused project part in `text`. Never the value. */
  return (text) => {
    const out = [];
    for (const m of text.matchAll(RUN_APP_HOST)) {
      const segments = new Set(m[1].toLowerCase().split('-').filter((s) => /^[a-z0-9]{10}$/.test(s) || /^\d{6,}$/.test(s)));
      if ([...segments].some(isRefused)) out.push([m.index, 'prod/staging Cloud Run project part']);
    }
    for (const m of text.matchAll(PROJECT_NUMBER_CONTEXT)) {
      if (isRefused(m[1] || m[2] || m[3])) out.push([m.index, 'prod/staging GCP project number']);
    }
    return out;
  };
}

test('repo scrub: no tracked file writes prod\'s or staging\'s Cloud Run project hash or project number', { timeout: 300000 }, () => {
  const findings = makeFindings(new Set(sandbox.SHIPPED_REFUSED_PROJECT_DIGESTS));
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
  assert.ok(listed.length > 2000, `git ls-files listed only ${listed.length} files`);
  const problems = [];
  for (const rel of listed) {
    let buf;
    try {
      buf = fs.readFileSync(path.join(ROOT, rel));
    } catch (err) {
      if (err.code === 'ENOENT') continue; // deleted in the working tree, not yet committed
      throw err;
    }
    if (buf.subarray(0, 8192).includes(0)) continue; // binary
    const text = buf.toString('utf8');
    for (const [offset, kind] of findings(text)) problems.push(`${rel}:${text.slice(0, offset).split('\n').length}: ${kind}`);
  }
  assert.deepEqual(problems.sort(), [], 'prod/staging project parts in a PUBLIC repo (values not shown): use a synthetic run.app host in tests, a gcloud read in docs');
});

test('the reader finds a refused part in every place it is written (stand-in digests)', () => {
  const findings = makeFindings(new Set(['zq7stand1n', '987650000001'].map(sandbox.projectPartDigest)));
  for (const text of ['https://web-zq7stand1n-uw.a.run.app/x', 'https://tag---web-zq7stand1n-uw.a.run.app', 'https://web-987650000001.us-west1.run.app/x',
    'projects/987650000001/secrets/K', '987650000001-compute@developer.gserviceaccount.com', 'service-987650000001@gcp-sa-run.iam.gserviceaccount.com']) {
    assert.equal(findings(text).length, 1, text);
    assert.ok(!findings(text)[0][1].includes('987650000001') && !findings(text)[0][1].includes('zq7stand1n'));
  }
  for (const clean of ['https://web-abc123def4-uw.a.run.app/x', 'https://web-987654321098.us-west1.run.app', 'projects/pivota-sandbox/secrets/K']) {
    assert.deepEqual(findings(clean), [], clean);
  }
});
