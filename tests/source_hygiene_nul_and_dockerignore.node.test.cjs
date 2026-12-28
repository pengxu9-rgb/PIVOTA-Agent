'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_ROOTS = ['src', 'mcp-server', 'safety-kernel'];
const TEXT_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.ts', '.json']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage']);

function walkSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

test('all gateway JS/TS/JSON source files are free of raw 0x00 NUL bytes', () => {
  const offenders = [];
  let scanned = 0;
  for (const relRoot of SOURCE_ROOTS) {
    const absRoot = path.join(ROOT, relRoot);
    assert.ok(fs.existsSync(absRoot), `expected ${relRoot} directory to exist`);
    for (const file of walkSourceFiles(absRoot)) {
      scanned += 1;
      const buf = fs.readFileSync(file);
      const nulOffset = buf.indexOf(0x00);
      if (nulOffset !== -1) {
        offenders.push(`${path.relative(ROOT, file)} (byte offset ${nulOffset})`);
      }
    }
  }
  assert.ok(scanned > 100, `expected >100 source files scanned, got ${scanned}`);
  assert.deepEqual(offenders, []);
});

test('canonicalPdpOwnMoney and discoveryFeed preserve runtime U+0000 key delimiters without raw NUL source bytes', () => {
  for (const rel of ['src/services/canonicalPdpOwnMoney.js', 'src/services/discoveryFeed.js']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(text.includes('\0'), false, `${rel} must not contain raw NUL byte`);
    assert.equal(text.includes('\\u0000'), true, `${rel} must use \\u0000 escape sequence`);
  }
});

test('.dockerignore excludes static reports/ and tmp/ bloat while keeping sentinel watermark exception', () => {
  const lines = fs
    .readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.ok(lines.includes('reports'), 'expected reports in .dockerignore');
  assert.ok(lines.includes('tmp'), 'expected tmp in .dockerignore');
  assert.ok(
    lines.includes('!tests/fixtures/external_seed_sentinel_watermarks.json'),
    'expected sentinel watermarks exception preserved in .dockerignore',
  );
});
