'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const net = require('node:net');
const { createPublicOnlyConnectProxy } = require('../services/publicOnlyConnectProxy');
const { isPrivateIpAddress } = require('../photoBackendClient');
const { DECLARED_USER_AGENT } = require('../services/declaredUserAgent');
const { hash, check, validate, PARTNER, PORTABLE, OPAQUE, CHECKOUT, controlledNetwork, fetchPinned, product, checkout } = require('./storefront');

function createRunner({ partner = false, chromium, fetchResource = fetchPinned, leaseMs = 30000, executablePath } = {}) {
  const held = new Map();
  const used = new Map();
  let active = 0;
  async function run(action, input) {
    const write = action === 'open';
    check(write || action === 'inspect');
    validate(input, write);
    check(input.strategy === (partner ? PARTNER : PORTABLE));
    check(Array.isArray(input.pins) && input.pins.length > 0 && input.pins.length <= 32
      && input.pins.every(ip => net.isIPv4(ip) && !isPrivateIpAddress(ip)));
    check(active < 4);
    if (write) {
      for (const [id, until] of used) if (until <= Date.now()) used.delete(id);
      check(!used.has(input.binding) && used.size < 4096);
      used.set(input.binding, Date.now() + 120000);
    }
    active++;
    // No direct browser network while untrusted store code runs. The payment
    // partner installs its own network policy BEFORE taking the page.
    let adopted = false, browser, retained = false, closed = false;
    const proxy = createPublicOnlyConnectProxy({ lookup: async (...args) => {
      check(adopted);
      return dns.promises.lookup(...args);
    } });
    const close = async () => {
      if (closed) return;
      closed = true;
      await browser?.close().catch(() => {});
      await proxy.close().catch(() => {});
      active--;
    };
    const deadline = Date.now() + (write ? 4700 : 2250);
    const timer = setTimeout(() => { void browser?.close().catch(() => {}); }, deadline - Date.now());
    const origin = 'https://' + input.host;
    try {
      const transport = await proxy.start();
      browser = await (chromium || require('playwright').chromium).launch({
        chromiumSandbox: true, headless: true, proxy: { ...transport, bypass: '<-loopback>' },
        args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
        env: { PATH: process.env.PATH, HOME: '/tmp', LANG: 'en_US.UTF-8' }, executablePath, timeout: 1800,
      });
      async function visit(entry) {
        const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, userAgent: DECLARED_USER_AGENT });
        ctx.setDefaultTimeout(1200);
        const page = await ctx.newPage();
        const { state, handler } = controlledNetwork(page, input, entry, fetchResource);
        if (entry !== input.path) state.added = true;
        await ctx.route('**/*', handler);
        await ctx.routeWebSocket('**/*', socket => { state.refused = true; return socket.close(); });
        ctx.on('page', popup => { if (!adopted) { state.refused = true; void popup.close().catch(() => {}); } });
        page.on('dialog', d => { if (!adopted) { state.refused = true; void d.dismiss().catch(() => {}); } });
        await page.goto(origin + entry, { waitUntil: 'domcontentloaded' });
        return { page, state, handler };
      }
      const { page, state, handler } = await visit(input.path);
      const { proof, store, button } = await product(page, state, input);
      check(!state.refused && Date.now() < deadline);
      if (!write) return proof;
      check(store === input.store && proof.unit === input.unit);
      state.armed = true;
      await button.click({ timeout: 900 });
      // Only one exact item action can leave the browser. Navigation may come
      // from client-side routing, a native form or a same-origin cart link.
      for (let i = 0; i < 55; i++) {
        check(!state.refused && Date.now() < deadline);
        if (state.next) {
          const path = state.next;
          state.next = null;
          await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
          continue;
        }
        if (state.added && CHECKOUT(page.url().slice(origin.length))) break;
        if (state.added && i >= 5) {
          const link = page.getByRole('link', { name: /^(?:go to )?checkout$/i });
          if (await link.count() === 1 && await link.isVisible()) {
            const target = new URL(await link.getAttribute('href'), origin);
            check(target.origin === origin && !target.username && !target.password && !target.hash
              && CHECKOUT(target.pathname + target.search));
            await page.goto(target.href, { waitUntil: 'domcontentloaded' });
            continue;
          }
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      check(state.added);
      const url = await checkout(page, state, input);
      if (!partner) {
        const path = url.slice(origin.length);
        check(OPAQUE.test(path));
        const clean = await visit(path);
        check(await checkout(clean.page, clean.state, input) === url && Date.now() < deadline);
        return { url };
      }
      check(Date.now() < deadline);
      const receipt = 'gc-' + crypto.randomBytes(16).toString('hex').match(/.{8}/g).join('-');
      const expires = Date.now() + Math.min(leaseMs, 30000);
      const expiry = setTimeout(() => {
        held.delete(input.binding);
        void close();
      }, expires - Date.now());
      held.set(input.binding, async (expected, installPolicy) => {
        clearTimeout(expiry);
        try {
          check(Date.now() < expires && expected === url && typeof installPolicy === 'function');
          check(await checkout(page, state, input) === url);
          await installPolicy(page);
          check(!state.refused && Date.now() < expires && page.url() === url);
          await page.context().unroute('**/*', handler);
          adopted = true;
          const hardStop = setTimeout(() => void close(), 15 * 60 * 1000);
          hardStop.unref();
          return { page, guestCartReceipt: receipt, close: async () => { clearTimeout(hardStop); await close(); } };
        } catch {
          await close();
          throw new Error('guest_session_refused');
        }
      });
      retained = true;
      return { url, receipt };
    } finally {
      clearTimeout(timer);
      // Chrome teardown can outlive the RPC deadline. Start it immediately,
      // keeping the capacity slot charged until the browser and proxy exit.
      if (!retained) void close();
    }
  }

  // Only the partner process gets this function. Never mount a session read
  // endpoint or serialize a Page, cookie jar, CDP connection or storage state.
  async function takeSession(idempotencyKey, checkoutUrl, installPolicy) {
    const binding = hash(idempotencyKey);
    const take = held.get(binding);
    check(take);
    held.delete(binding);
    return take(checkoutUrl, installPolicy);
  }
  return { run, takeSession };
}

module.exports = { createRunner };
