'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { createRunner } = require('./runner');
const { check } = require('./storefront');

// Separate private service. Never register on the public gateway, MCP or buyer app.
function createBrowserServer(runner, env = process.env) {
  const keys = { inspect: env.AGENPAZ_BROWSER_INSPECT_KEY, open: env.AGENPAZ_BROWSER_OPEN_KEY };
  check(keys.inspect !== keys.open && Object.values(keys).every(k => /^[a-zA-Z0-9_-]{43,128}$/.test(k)));
  const seen = new Map();
  return http.createServer({ requestTimeout: 6500, headersTimeout: 3500 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    try {
      check(req.method === 'POST' && ['/v1/inspect', '/v1/open'].includes(req.url)
        && req.headers['content-type'] === 'application/json');
      const action = req.url.slice(4);
      let body = Buffer.alloc(0);
      for await (const part of req) {
        check(body.length + part.length <= 4096);
        body = Buffer.concat([body, part]);
      }
      const want = crypto.createHmac('sha256', keys[action]).update(action + '\n').update(body).digest();
      const supplied = req.headers['x-cart-signature'];
      check(/^[a-f0-9]{64}$/.test(supplied) && crypto.timingSafeEqual(want, Buffer.from(supplied, 'hex')));
      const input = JSON.parse(body);
      const fields = ['nonce', 'at', 'host', 'path', 'variant', 'strategy', 'pins'];
      if (action === 'open') fields.push('unit', 'store', 'binding');
      check(Object.keys(input).sort().join('|') === fields.sort().join('|')
        && Number.isInteger(input.at) && Math.abs(Date.now() - input.at * 1000) < 10000
        && /^[a-f0-9]{32}$/.test(input.nonce));
      for (const [key, until] of seen) if (until <= Date.now()) seen.delete(key);
      check(!seen.has(input.nonce) && seen.size < 4096);
      seen.set(input.nonce, Date.now() + 25000);
      const result = await runner.run(action, input);
      res.end(JSON.stringify({ ...result, nonce: input.nonce }));
    } catch {
      res.writeHead(403);
      res.end('{}');
    }
  });
}

if (require.main === module) {
  // Standalone deployments can return independently verified portable links only.
  createBrowserServer(createRunner()).listen(Number(process.env.PORT || 8080));
}
module.exports = { createBrowserServer };
