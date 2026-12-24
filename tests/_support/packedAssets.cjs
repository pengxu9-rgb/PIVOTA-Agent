'use strict';

// A buyer page's script, style or logo as a browser gets it (src/agenpas/packedAsset.js): raw bytes over a loopback server,
// because supertest unpacks an answer before a test can see it.

const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

function fetchRaw(app, { host, path, accept }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const req = http.get({ host: '127.0.0.1', port: server.address().port, path, agent: false,
        headers: { Host: host, ...(accept === undefined ? {} : { 'Accept-Encoding': accept }) } }, (res) => {
        const parts = [];
        res.on('data', (part) => parts.push(part));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(parts) }); });
      });
      req.on('error', reject);
    });
  });
}

/** `file` is served whole in each encoding a browser may ask for, the smallest it takes, and says so. */
async function assertPacked(app, { host, path, file }) {
  for (const [accept, encoding, unpack] of [
    ['gzip, deflate, br, zstd', 'br', zlib.brotliDecompressSync],
    ['gzip, deflate', 'gzip', zlib.gunzipSync],
    ['gzip, br;q=0', 'gzip', zlib.gunzipSync],
    ['identity', undefined, (bytes) => bytes],
    [undefined, undefined, (bytes) => bytes],
  ]) {
    const res = await fetchRaw(app, { host, path, accept });
    assert.deepEqual([res.status, res.headers['content-encoding'], res.headers.vary], [200, encoding, 'Accept-Encoding'], `${path} ${accept}`);
    assert.equal(Number(res.headers['content-length']), res.bytes.length);
    assert.ok(unpack(res.bytes).equals(file), `${path} ${accept}: the file itself`);
    if (encoding) assert.ok(res.bytes.length < file.length, `${path} ${accept}: smaller`);
  }
}

module.exports = { assertPacked, fetchRaw };
