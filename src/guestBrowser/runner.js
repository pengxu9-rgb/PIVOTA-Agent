'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const net = require('node:net');
const { createPublicOnlyConnectProxy } = require('../services/publicOnlyConnectProxy');
const { isPrivateIpAddress } = require('../photoBackendClient');
const { DECLARED_USER_AGENT } = require('../services/declaredUserAgent');
const { inspectPromotions } = require('./promotions');
const { hash, check, validate, PARTNER, PORTABLE, OPAQUE, CHECKOUT, controlledNetwork, fetchPinned,
  waitForReadEvidence, discover, product, checkout } = require('./storefront');

// Capacity dials. Rendering work (inspect and open while they run) and retained partner
// sessions (unclaimed bookings and adopted checkouts, up to 15 minutes each) are counted
// separately, so checkouts in progress never starve inspection. Each browser costs memory:
// size the service for (active + held) browsers.
const DEFAULT_MAX_ACTIVE = 4;
const DEFAULT_MAX_HELD = 4;
const HEALTH_TTL_MS = 30000;
const HINT_BUDGET_MS = 100;
const INSPECT_RESERVE_MS = 150;

function dial(value, fallback) {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isSafeInteger(n) && n >= 1 && n <= 32 ? n : fallback;
}

// Only backend-resolved public IPv4 addresses. The browser and the pinned fetch never resolve a name.
function publicPins(pins) {
  return Array.isArray(pins) && pins.length > 0 && pins.length <= 32
    && pins.every(ip => typeof ip === 'string' && net.isIPv4(ip) && !isPrivateIpAddress(ip));
}

// Chromium's own network goes only to this process's public-only CONNECT proxy, and that
// proxy refuses every name until a partner has adopted the page and installed its policy.
// Before adoption every request is served by the interception handler (controlledNetwork).
function guardedLookup(session, lookup) {
  return async (...args) => {
    check(session.adopted === true);
    return lookup(...args);
  };
}

// The sandbox is never disabled. Loopback is NOT bypassed ('<-loopback>' removes Chromium's
// implicit loopback bypass), so localhost also goes through the refusing proxy. Playwright
// already passes --disable-dev-shm-usage on every Chromium launch (shared memory in /tmp, not
// a size-limited /dev/shm); that only moves the browser process's shared-memory files and
// does not weaken the renderer sandbox, so it is not repeated here.
function launchOptions(transport, executablePath, timeout = 1800) {
  return {
    chromiumSandbox: true, headless: true, proxy: { ...transport, bypass: '<-loopback>' },
    args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    env: { PATH: process.env.PATH, HOME: '/tmp', LANG: 'en_US.UTF-8' }, executablePath, timeout,
  };
}

const CONTEXT_OPTIONS = Object.freeze({ serviceWorkers: 'block', acceptDownloads: false, userAgent: DECLARED_USER_AGENT });

// The required product proof has already met the inspection deadline. Never
// give an optional DOM evaluation the rest of the RPC. Closing this inspection's
// browser in run() also interrupts a pending evaluation after a timeout.
async function inspectWithPromotions(page, state, url, proof, deadline) {
  const now = Date.now();
  const until = Math.min(now + HINT_BUDGET_MS, deadline - INSPECT_RESERVE_MS);
  if (until <= now) return proof;
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, until - now); });
    const hints = await Promise.race([inspectPromotions(page), timeout]);
    // Timing out drops only the hints. A refused request, write or navigation
    // during the read still invalidates the inspection.
    check(!state.refused && !state.armed && !state.added && page.url() === url);
    return hints && Date.now() < until ? { ...proof, promotion_hints: hints } : proof;
  } finally {
    clearTimeout(timer);
  }
}

function createRunner({
  partner = false, chromium, fetchResource = fetchPinned, leaseMs = 30000, executablePath,
  lookup = dns.promises.lookup, env = process.env,
  maxActive = dial(env.AGENPAZ_BROWSER_MAX_ACTIVE, DEFAULT_MAX_ACTIVE),
  maxHeld = dial(env.AGENPAZ_BROWSER_MAX_HELD, DEFAULT_MAX_HELD),
} = {}) {
  // Loaded once, now: never inside a request deadline. A missing or broken install throws here.
  const browserType = chromium || require('playwright').chromium;
  const readOnly = env.AGENPAZ_BROWSER_READ_ONLY === '1';
  check(Number.isSafeInteger(maxActive) && maxActive >= 1 && Number.isSafeInteger(maxHeld) && maxHeld >= 1);
  const held = new Map();
  const used = new Map();
  const counts = { active: 0, held: 0 };

  function newProxy(session) {
    return createPublicOnlyConnectProxy({ lookup: guardedLookup(session, lookup) });
  }

  async function run(action, input) {
    const write = action === 'open';
    const discovery = action === 'discover';
    check(!readOnly || !write);
    check(write || discovery || action === 'inspect');
    check(!Object.hasOwn(input, 'promotion_hints') || (action === 'inspect' && input.promotion_hints === true));
    validate(input, write, discovery);
    check(input.strategy === (partner ? PARTNER : PORTABLE));
    check(publicPins(input.pins));
    const keeps = partner && write;
    check(counts.active < maxActive && (!keeps || counts.held < maxHeld));
    if (write) {
      for (const [id, until] of used) if (until <= Date.now()) used.delete(id);
      check(!used.has(input.binding) && used.size < 4096);
      used.set(input.binding, Date.now() + 120000);
    }
    // A partner open reserves its held slot up front, so concurrent opens cannot overshoot.
    counts.active++;
    if (keeps) counts.held++;
    let chargedActive = true, chargedHeld = keeps;
    const release = () => {
      if (chargedActive) { chargedActive = false; counts.active--; }
      if (chargedHeld) { chargedHeld = false; counts.held--; }
    };
    const session = { adopted: false };
    const proxy = newProxy(session);
    let browser, retained = false, closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await browser?.close().catch(() => {});
      await proxy.close().catch(() => {});
      release();
    };
    const deadline = Date.now() + (write ? 4700 : 2250);
    const timer = setTimeout(() => { void browser?.close().catch(() => {}); }, deadline - Date.now());
    const origin = 'https://' + input.host;
    try {
      const transport = await proxy.start();
      browser = await browserType.launch(launchOptions(transport, executablePath));
      async function visit(entry) {
        const ctx = await browser.newContext({ ...CONTEXT_OPTIONS });
        ctx.setDefaultTimeout(1200);
        const page = await ctx.newPage();
        const { state, handler } = controlledNetwork(page, input, entry, fetchResource);
        if (entry !== input.path) state.added = true;
        await ctx.route('**/*', handler);
        await ctx.routeWebSocket('**/*', socket => { state.refused = true; return socket.close(); });
        ctx.on('page', popup => { if (!session.adopted) { state.refused = true; void popup.close().catch(() => {}); } });
        page.on('dialog', d => { if (!session.adopted) { state.refused = true; void d.dismiss().catch(() => {}); } });
        await page.goto(origin + entry, { waitUntil: 'domcontentloaded' });
        return { page, state, handler };
      }
      const { page, state, handler } = await visit(input.path);
      // This capability belongs only to the isolated, inspection-only service.
      // No caller field can opt a checkout or partner runner into it.
      if (readOnly && !partner) {
        state.readOnly = true;
        await waitForReadEvidence(page, state, input);
      }
      if (discovery) {
        const variant = await discover(page, state, input);
        check(!state.refused && !state.armed && !state.added && Date.now() < deadline);
        return { variant };
      }
      const { proof, store, button, quantityControl } = await product(page, state, input);
      check(!state.refused && Date.now() < deadline);
      if (action === 'inspect' && input.promotion_hints === true) {
        return await inspectWithPromotions(page, state, origin + input.path, proof, deadline);
      }
      if (!write) return proof;
      check(store === input.store && proof.unit === input.unit);
      if (quantityControl) {
        await quantityControl.fill('1');
        check(await quantityControl.inputValue() === '1' && !state.refused);
      }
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
          session.adopted = true;
          const hardStop = setTimeout(() => void close(), 15 * 60 * 1000);
          hardStop.unref();
          return { page, guestCartReceipt: receipt, close: async () => { clearTimeout(hardStop); await close(); } };
        } catch {
          await close();
          throw new Error('guest_session_refused');
        }
      });
      // The booking no longer renders: it frees its rendering slot and keeps only its held slot.
      if (chargedActive) { chargedActive = false; counts.active--; }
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

  // Readiness: proves this process can launch Chromium WITH its sandbox (a sandbox that cannot
  // start makes the launch fail). No store page, no network: the probe browser gets a proxy
  // that refuses every name. One probe at a time; a success is reused for HEALTH_TTL_MS.
  let healthyAt = 0;
  let probing = null;
  async function health() {
    if (Date.now() - healthyAt < HEALTH_TTL_MS) return true;
    if (!probing) {
      probing = (async () => {
        const proxy = newProxy({ adopted: false });
        let browser;
        try {
          browser = await browserType.launch(launchOptions(await proxy.start(), executablePath, 10000));
          const ctx = await browser.newContext({ ...CONTEXT_OPTIONS });
          const page = await ctx.newPage();
          await page.setContent('<p id="ok">ok</p>');
          check(await page.locator('#ok').textContent() === 'ok');
          healthyAt = Date.now();
          return true;
        } catch {
          return false;
        } finally {
          await browser?.close().catch(() => {});
          await proxy.close().catch(() => {});
          probing = null;
        }
      })();
    }
    return probing;
  }

  const capacity = () => ({ active: counts.active, held: counts.held, maxActive, maxHeld });
  return { run, takeSession, health, capacity };
}

module.exports = { createRunner, launchOptions, guardedLookup, publicPins, dial, CONTEXT_OPTIONS, inspectWithPromotions };
