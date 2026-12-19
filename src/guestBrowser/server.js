'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { createRunner } = require('./runner');
const { check } = require('./storefront');

// Separate private service. Never register on the public gateway, MCP or buyer app.
//
// ONE INSTANCE (Cloud Run max-instances 1). The replay caches (`seen` nonces here, `used`
// bindings and `held` sessions in the runner) live in this process. A signed request replayed
// to a second instance inside its 10 s window would pass that instance's checks and write a
// second cart; a partner session can only be claimed in the process that holds its browser.
// What does not depend on this process: the backend binds a partner session to the unpredictable
// receipt returned by ITS open call, so a session opened by a replay carries another receipt and
// is refused at confirmation. Running several instances safely needs an atomic shared
// set-if-absent with expiry (nonce 25 s, binding 120 s) checked before launch, plus routing of
// each claim to the owning process. Neither exists, so the service runs one instance.
const HEALTH_PATHS = Object.freeze(['/health', '/healthz']);

function createBrowserServer(runner, env = process.env) {
  const keys = { inspect: env.AGENPAZ_BROWSER_INSPECT_KEY, open: env.AGENPAZ_BROWSER_OPEN_KEY };
  const mode = env.AGENPAZ_BROWSER_READ_ONLY ?? '0';
  check(mode === '0' || mode === '1');
  const readOnly = mode === '1';
  const valid = k => typeof k === 'string' && /^[a-zA-Z0-9_-]{43,128}$/.test(k);
  check(valid(keys.inspect));
  check(readOnly ? keys.open === undefined : valid(keys.open) && keys.inspect !== keys.open);
  const seen = new Map();
  return http.createServer({ requestTimeout: 6500, headersTimeout: 3500 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && HEALTH_PATHS.includes(req.url)) {
      // Unsigned readiness. It only proves a sandboxed Chromium launches (runner.health: one launch
      // at a time, a success reused for 30 s). /health is the one the deploy probe reaches: Cloud
      // Run's front end reserves some paths ending in "z", so /healthz may never reach the container.
      const ok = await runner.health().catch(() => false);
      res.writeHead(ok === true ? 200 : 503);
      res.end(ok === true ? '{"ok":true,"sandbox":true}' : '{}');
      return;
    }
    try {
      check(req.method === 'POST' && ['/v1/inspect', '/v1/discover', '/v1/open'].includes(req.url)
        && req.headers['content-type'] === 'application/json');
      const action = req.url.slice(4);
      check(!readOnly || action === 'inspect' || action === 'discover');
      let body = Buffer.alloc(0);
      for await (const part of req) {
        check(body.length + part.length <= 4096);
        body = Buffer.concat([body, part]);
      }
      const key = action === 'discover' ? keys.inspect : keys[action];
      const want = crypto.createHmac('sha256', key).update(action + '\n').update(body).digest();
      const supplied = req.headers['x-cart-signature'];
      check(/^[a-f0-9]{64}$/.test(supplied) && crypto.timingSafeEqual(want, Buffer.from(supplied, 'hex')));
      const input = JSON.parse(body);
      const fields = ['nonce', 'at', 'host', 'path', 'strategy', 'pins'];
      if (action !== 'discover') fields.push('variant');
      if (action === 'open') fields.push('unit', 'store', 'binding');
      if (action === 'inspect' && input.promotion_hints === true) fields.push('promotion_hints');
      check(Object.keys(input).length === fields.length && fields.every(k => Object.hasOwn(input, k))
        && Number.isInteger(input.at) && Math.abs(Date.now() - input.at * 1000) < 10000
        && /^[a-f0-9]{32}$/.test(input.nonce));
      for (const [key, until] of seen) if (until <= Date.now()) seen.delete(key);
      check(!seen.has(input.nonce) && seen.size < 4096);
      seen.set(input.nonce, Date.now() + 25000);
      const result = await runner.run(action, input);
      res.end(JSON.stringify(action === 'discover' ? { variant: result.variant, nonce: input.nonce }
        : { ...result, nonce: input.nonce }));
    } catch {
      res.writeHead(403);
      res.end('{}');
    }
  });
}

// Standalone deployments can return independently verified portable links only. Playwright is
// loaded, the keys are checked and a sandboxed launch is proven BEFORE the port opens: a broken
// install, a missing browser, bad keys or a sandbox that cannot start exits non-zero and never
// reports ready.
async function main(env = process.env) {
  const runner = createRunner({ env });
  const server = createBrowserServer(runner, env);
  if (await runner.health() !== true) throw new Error('guest_browser_unhealthy');
  await new Promise(resolve => server.listen(Number(env.PORT || 8080), resolve));
  return server;
}

if (require.main === module) {
  main().catch(() => process.exit(1));
}
module.exports = { createBrowserServer, main };
