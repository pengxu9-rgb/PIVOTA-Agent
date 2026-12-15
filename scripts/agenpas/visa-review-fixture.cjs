'use strict';

// Run node scripts/agenpas/visa-review-fixture.cjs for a loopback-only
// Shopping Agent test session. No cookies, accounts, link tokens or API calls.
// The production router deliberately serves neither script.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { checkoutHeader } = require('../../src/agenpas/checkoutHeader');

function shell(session = false) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>Test a Visa review on AgenPaz</title>
<link rel="icon" type="image/svg+xml" href="/agenpas/assets/agenpaz-mark-light.svg">
<link rel="stylesheet" href="/agenpas/assets/app.css">
<script src="/agenpas/assets/money.js" defer></script>
<script src="/agenpas/assets/visa-review.js" defer></script>
<script src="${session ? '/shopping-agent/visa/session.js' : '/fixture.js'}" defer></script>
</head>
<body>
<div class="shell">
${checkoutHeader}
<main id="app" aria-live="polite"></main>
<footer class="foot">Shopping Agent test session · No real payment or order</footer>
</div>
</body>
</html>`;
}

function review(operation, now) {
  return {
    review_id: 'scr_' + (operation === 'create' ? 'a' : 'b').repeat(32),
    review_status: 'pending', payment_authorized: false, expires_at: now + 300,
    merchant: 'brand.example', product_name: 'Tee', variant_title: 'S', quantity: 2,
    currency: 'USD', unit_minor: 4500, shipping_minor: 500, tax_minor: 100, total_minor: 9600,
    network: 'Visa', last4: '4242', ship_to: 'Ana Brown, 1 Main St, Austin, TX 78701, US',
    operation, price_source: 'merchant_quote', quote_expires_at: now + 180,
    grant_expires_at: now + 900, limit_minor: 20000, remaining_minor: operation === 'create' ? 20000 : 10400,
  };
}

function fixture() {
  const operation = window.location.pathname === '/create' ? 'create' : 'draw';
  const mockSessionReview = review(operation, Math.floor(Date.now() / 1000));
  window.agenpazVisaReview.mount(document.getElementById('app'), mockSessionReview, async ({ action }) =>
    ({ create: 'challenge', draw: 'issued', cancel: 'cancelled' })[action]);
}

const content = new Map([
  ['/create', ['text/html; charset=utf-8', shell()]],
  ['/draw', ['text/html; charset=utf-8', shell()]],
  ['/fixture.js', ['text/javascript; charset=utf-8', review.toString() + '\n(' + fixture.toString() + ')();']],
]);
for (const name of ['app.css', 'money.js', 'visa-review.js', 'HankenGrotesk-Variable.woff2',
  'agenpaz-mark-light.svg', 'agenpaz-mark-dark.svg', 'agenpaz-lockup-light.svg', 'agenpaz-lockup-dark.svg']) {
  const type = { '.svg': 'image/svg+xml', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' };
  content.set('/agenpas/assets/' + name, [type[path.extname(name)],
    fs.readFileSync(path.join(__dirname, '../../src/agenpas/assets', name))]);
}

function server() {
  return http.createServer((req, res) => {
    const entry = content.get(req.url);
    if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + req.socket.localPort || !entry) {
      return res.writeHead(404).end();
    }
    res.writeHead(200, {
      'Content-Type': entry[0], 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; font-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(entry[1]);
  });
}

if (require.main === module) {
  const app = server();
  app.listen(0, '127.0.0.1', () => {
    for (const step of ['create', 'draw']) console.log('http://127.0.0.1:' + app.address().port + '/' + step);
  });
}

module.exports = { shell, review, server };
