/*
 * The Shop sign-in's callback page (pivota-backend ADR-036, the Shop Pay rail). Shop redirects the buyer here, in the
 * popup the AgenPaz page opened, with `?code=…&state=…` (or `?error=…&state=…`). This script drops the query from the
 * address bar first (Shop's code never stays in history), posts it with this browser's binding cookie, and says what
 * happened. It shows only fixed wording: nothing from the address bar or an answer is ever put on the page as markup.
 */
(function () {
  'use strict';

  var app = document.getElementById('app');
  var params;
  try {
    params = new URLSearchParams(window.location.search);
  } catch (e) {
    params = null;
  }
  try {
    window.history.replaceState(null, '', window.location.pathname);
  } catch (e) { /* ignore */ }

  var WORDS = {
    login_expired: ['This sign-in took too long', 'Go back to your AgenPaz page and sign in to Shop again.'],
    login_declined: ["You didn't finish signing in", 'Go back to your AgenPaz page to sign in to Shop when you are ready.'],
    login_failed: ["Shop didn't accept that sign-in", 'Go back to your AgenPaz page and sign in to Shop again.'],
    login_invalid: ["This sign-in can't be finished here", 'Go back to your AgenPaz page and sign in to Shop again, in this same browser.'],
    login_closed: ['Nothing more to do here', 'Your purchase has moved on. Go back to your AgenPaz page.'],
    store_not_supported: ["This store doesn't take Shop Pay here", 'Go back to the chat to choose another way to pay.'],
    store_refused: ["The store didn't accept the Shop sign-in", 'Go back to the chat to choose another way to pay.'],
    purchase_not_found: ["We can't find this purchase", 'Go back to the chat for a new link.'],
  };

  function show(title, body, retry) {
    while (app.firstChild) app.removeChild(app.firstChild);
    var card = document.createElement('section');
    card.className = 'card';
    var h = document.createElement('h1');
    h.textContent = title;
    var p = document.createElement('p');
    p.textContent = body;
    card.appendChild(h);
    card.appendChild(p);
    if (retry) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-primary';
      b.textContent = 'Try again';
      b.addEventListener('click', function () { b.disabled = true; send(); });
      card.appendChild(b);
    }
    app.appendChild(card);
  }

  var state = params && params.get('state');
  var code = params && params.get('code');
  var error = params && params.get('error');
  var body = null;
  if (state && code && !error) body = { state: state, code: code };
  else if (state && error && !code) body = { state: state, error: error };

  function send() {
    show('Finishing your Shop sign-in…', 'This takes a few seconds.', false);
    fetch('/agenpas/api/oauth/shop/callback', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      // The binding cookie is this browser's proof that it started the sign-in.
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (b) { return { status: res.status, body: b }; });
    }).then(function (r) {
      if (r.status === 200 && r.body && r.body.signed_in === true) {
        show("You're signed in to Shop", 'Go back to your AgenPaz page: it shows your total next. You can close this window.', false);
        setTimeout(function () { try { window.close(); } catch (e) { /* ignore */ } }, 1500);
        return;
      }
      var code = r.body && typeof r.body.error === 'string' ? r.body.error : null;
      if (r.status === 503 || r.status === 429 || !code) {
        show("We couldn't finish signing in just now", 'Please try again in a moment.', true);
        return;
      }
      var w = Object.prototype.hasOwnProperty.call(WORDS, code) ? WORDS[code] : WORDS.login_invalid;
      show(w[0], w[1], false);
    }).catch(function () {
      show("We couldn't finish signing in just now", 'Please try again in a moment.', true);
    });
  }

  if (!body) {
    show("This sign-in can't be finished here", 'Go back to your AgenPaz page and sign in to Shop again.', false);
    return;
  }
  send();
})();
