// The AgenPaz product picker (Chance fix plan step 5b), on the 5a API (src/selection/router.js). Ported from the
// reviewed prototype's select.html; served from /agenpas/assets/select.js under the AgenPas CSP (script-src 'self').
//
// THE LINK. /agenpaz/s/<sel_id>#s=<launch token>. The token is in the fragment (never sent to a server). The page
// trades it for a session token (`open`), then sends the session in X-Selection-Session on every call: no cookie, so
// an embedded WebView that drops cookies still works. Both are kept in sessionStorage so a reload resumes; when
// sessionStorage is unavailable the fragment is left in place instead, so a reload can open again.
//
// IN AN AGENT'S APP (step 6). `?in_app=1` on the link means the agent opened it in its own in-app browser or WebView,
// where card and passkey screens can fail: the page then offers "Open in your browser" (a 5-minute link for this
// selection, from the `transfer` action, to open or copy). Display only: it grants nothing. The transfer link never
// carries it, so the offer does not follow the buyer into the real browser.
//
// FROM THE CHAT (`chosen_in_chat` in the answer, only while the server's switch is on). The option the buyer named in the
// chat is picked for them and its price asked for, once per version and option (`asked`), however often the page reads
// again; after that it takes a tap. The buyer sees it and can change it, and only their own tap goes to checkout. Coming
// back to a page that stayed open, it reads again: the chat may have moved the selection meanwhile.
//
// NAVIGATION. The page posts only to its own selection's API and navigates only to the checkout URL the API answers
// (the AgenPas purchase page on this same origin). It never follows a product or photo URL.
'use strict'
;(() => {
  const byId = (id) => document.getElementById(id)
  const make = (tag, cls, text) => {
    const el = document.createElement(tag)
    if (cls) el.className = cls
    if (text != null) el.textContent = text
    return el
  }
  const money = (amount) =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount / 100)
  const label = (value) => (value === 'Default Title' ? 'Standard option' : value)

  const SEL = (/^\/agenpaz\/s\/(sel_[0-9a-f]{24})$/.exec(location.pathname) || [])[1]
  const API = '/agenpaz/api/s/' + SEL
  const KEY = 'agenpaz.selection.' + SEL
  const store = (() => {
    try {
      const s = window.sessionStorage
      s.setItem(KEY + '.probe', '1')
      s.removeItem(KEY + '.probe')
      return s
    } catch {
      return null
    }
  })()
  const load = () => {
    try {
      const v = JSON.parse((store && store.getItem(KEY)) || 'null')
      return v && typeof v === 'object' ? v : {}
    } catch {
      return {}
    }
  }
  const save = () => {
    try {
      if (store) store.setItem(KEY, JSON.stringify(auth))
    } catch {
      /* the fragment stays in place instead */
    }
  }
  const auth = load() // { launch, session, inApp }
  const fromLink = new URLSearchParams(location.hash.slice(1)).get('s')
  if (fromLink) {
    if (fromLink !== auth.launch) auth.session = null
    auth.launch = fromLink
    auth.inApp = new URLSearchParams(location.search).get('in_app') === '1'
    save()
    // Keep the token out of the address bar (and out of a screenshot or a copied URL) once it is stored.
    if (store) history.replaceState(null, '', location.pathname)
  }

  const approve = byId('approve')
  let data,
    options,
    rows,
    picks = [],
    busy = false,
    approving = false,
    expiry,
    photoKey,
    photoGeneration = 0,
    staleRetry = false,
    asked

  class Failure extends Error {
    constructor(status, body) {
      super('Selection unavailable')
      this.status = status
      this.body = body
    }
  }

  async function call(body) {
    const headers = { 'Content-Type': 'application/json' }
    if (body.action !== 'open') headers['X-Selection-Session'] = auth.session || ''
    return fetch(API, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(45000),
      headers,
      body: JSON.stringify(body),
    })
  }
  async function json(response) {
    let body = null
    try {
      body = await response.json()
    } catch {
      body = null
    }
    if (body && typeof body.session === 'string') {
      auth.session = body.session
      save()
    }
    if (!response.ok) throw new Failure(response.status, body)
    return body
  }
  async function open() {
    if (!auth.launch) throw new Failure(401, { error: 'link_invalid' })
    return json(await call({ action: 'open', token: auth.launch }))
  }
  // POST only to this selection's API. A lapsed session is renewed once from the stored link.
  async function request(body) {
    if (body.action !== 'open' && !auth.session) await open()
    let response = await call(body)
    if (response.status === 401 && auth.launch) {
      await open()
      response = await call(body)
    }
    if (body.action !== 'photo') return json(response)
    if (!response.ok) throw new Failure(response.status, null)
    const blob = await response.blob()
    if (!['image/png', 'image/webp', 'image/jpeg'].includes(blob.type) || blob.size > 2097152)
      throw Error('Image unavailable')
    return new Promise((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(r.result)
      r.onerror = reject
      r.readAsDataURL(blob)
    })
  }

  const mediaCache = new Map()
  const lanes = Array.from({ length: 4 }, () => Promise.resolve())
  let lane = 0
  function scheduleImage(id) {
    const index = lane++ % lanes.length
    const task = lanes[index].then(() => request({ action: 'photo', variant_id: id || 'product' })).catch(() => null)
    lanes[index] = task.then(() => {})
    return task
  }
  function mediaID(id) {
    return (id && rows.find((r) => r.id === id)?.photo) || data.product_photo || null
  }
  function imageFor(id) {
    const key = mediaID(id)
    if (!key) return Promise.resolve(null)
    if (!mediaCache.has(key)) {
      if (mediaCache.size >= 16) mediaCache.delete(mediaCache.keys().next().value)
      const own = id && rows.find((r) => r.id === id)?.photo === key
      mediaCache.set(key, scheduleImage(own ? id : null))
    }
    return mediaCache.get(key)
  }
  async function showImage(id) {
    const key = mediaID(id)
    const panel = document.querySelector('.panel')
    if (!data.photos || !key) {
      photoGeneration++
      photoKey = null
      panel.classList.add('no-photo')
      return
    }
    if (key === photoKey) {
      if (id) byId('photo').alt = data.name + ' · ' + label(rows.find((r) => r.id === id).title)
      return
    }
    const generation = ++photoGeneration
    photoKey = key
    const img = byId('photo')
    img.hidden = true
    byId('zoom').hidden = true
    const src = await imageFor(id)
    if (generation !== photoGeneration) return
    panel.classList.toggle('no-photo', !src)
    if (!src) return
    img.alt = data.name + (id && rows.find((r) => r.id === id)?.photo ? ' · ' + label(rows.find((r) => r.id === id).title) : '')
    img.onerror = () => {
      if (generation === photoGeneration) panel.classList.add('no-photo')
    }
    img.onload = () => {
      if (generation !== photoGeneration) return
      const figure = img.closest('figure')
      const ratio = img.naturalWidth / img.naturalHeight
      figure.classList.toggle('square', ratio >= 0.94)
      figure.classList.toggle('studio', ratio > 0.78 && ratio < 0.94)
    }
    img.src = src
    img.hidden = false
    byId('zoom').hidden = false
  }

  function range(list) {
    const prices = list.filter((r) => r.available).map((r) => r.listed_minor)
    if (!prices.length || !prices.every((n) => Number.isSafeInteger(n) && n > 0)) return ''
    const lo = Math.min(...prices),
      hi = Math.max(...prices)
    return lo === hi ? money(lo) : money(lo) + ' – ' + money(hi)
  }
  // The one price of everything in stock among these, or null: none known, or more than one.
  function onePrice(list) {
    const prices = new Set(list.filter((r) => r.available).map((r) => r.listed_minor))
    const [price] = prices
    return prices.size === 1 && Number.isSafeInteger(price) && price > 0 ? price : null
  }
  const match = (r, sel) => sel.every((value, i) => value === null || value === r.values[i])
  const possible = (sel) => rows.some((r) => r.available && match(r, sel))
  const exact = () => !picks.includes(null) && rows.find((r) => r.available && match(r, picks))

  function choose(index, value) {
    if (busy || picks[index] === value) return
    const next = picks.slice()
    next[index] = value
    // An earlier option is always editable. Keep compatible later choices; never substitute one.
    const cleared = []
    if (!possible(next)) {
      const rest = next.splice(index + 1)
      rest.forEach((v, j) => {
        if (v != null && !possible([...next, v])) {
          cleared.push(options[index + j + 1].name)
          next.push(null)
        } else next.push(v)
      })
    }
    if (!possible(next)) return
    picks = next
    const selected = exact()
    if (selected) send('select', { variant_id: selected.id })
    else send('draft', { picks }, cleared.length ? 'Choose ' + cleared.join(' and ') + ' again for this combination.' : '')
  }

  function unavailableNote(matches) {
    if (!matches.length) return 'Not offered'
    return matches.some((r) => r.blocked) ? 'Not available here' : 'Sold out'
  }
  function groups() {
    const container = byId('groups')
    const fragment = document.createDocumentFragment()
    options.forEach((axis, i) => {
      const field = make('fieldset')
      const title = make('legend', '', axis.name)
      if (picks[i] !== null) title.append(make('span', '', label(picks[i])))
      field.append(title)
      const prefix = picks.slice(0, i)
      const values = axis.values.map((value) => {
        const matches = rows.filter((r) => match(r, [...prefix, value]))
        return { value, available: matches.some((r) => r.available), matches, price: onePrice(matches) }
      })
      // Prices on the options of a group: on every one in stock or on none, and only when they differ. A price on one
      // alone (its dearest size sold out, say) reads as a special price; the range on top says the rest. Display only.
      const inStock = values.filter((x) => x.available).map((x) => x.price)
      const priced = !inStock.includes(null) && new Set(inStock).size > 1
      if (values.length > 12) {
        const select = make('select')
        select.dataset.choice = 'menu' + i
        select.setAttribute('aria-label', axis.name)
        const empty = new Option('Choose ' + axis.name, '')
        empty.disabled = true
        select.add(empty)
        for (const { value, available, matches, price } of values) {
          const note = !available ? unavailableNote(matches) : priced ? money(price) : ''
          const item = new Option(label(value) + (note ? ' · ' + note : ''), value)
          item.disabled = !available
          select.add(item)
        }
        select.value = picks[i] ?? ''
        select.onchange = () => choose(i, select.value)
        field.append(select)
      } else {
        const thumbnails = values.map((x) => (x.matches.find((r) => r.available) ?? x.matches[0])?.photo)
        const visual =
          thumbnails.every(Boolean) &&
          new Set(thumbnails).size === values.length &&
          /^(color|colour|shade|finish)$/i.test(axis.name) &&
          values.length <= 10 &&
          data.photos &&
          values.every((x) => x.matches.length) &&
          values.length > 1
        const size = /^(size|waist|length)$/i.test(axis.name) && axis.values.every((v) => v.length <= 4)
        const grid = make(
          'div',
          'grid' +
            (visual
              ? ' visual' + (values.length === 3 ? ' trio' : values.length <= 4 ? ' named' : ' many')
              : size
                ? ' size' + (priced ? ' priced' : '')
                : values.length === 2
                  ? ' pair'
                  : ''),
        )
        values.forEach(({ value, available, matches, price }, n) => {
          const b = make('button', 'piece')
          b.type = 'button'
          b.dataset.choice = i + '-' + n
          b.setAttribute('aria-label', label(value))
          b.setAttribute('aria-pressed', String(picks[i] === value))
          b.disabled = !available
          if (visual) {
            const first = matches.find((r) => r.available) || matches[0]
            const img = make('img', 'swatch')
            const chip = make('i', 'chip')
            img.alt = ''
            img.decoding = 'async'
            chip.append(img)
            b.append(chip)
            imageFor(first.id).then((src) => {
              if (src) img.src = src
              else b.classList.add('missing')
            })
            img.onerror = () => b.classList.add('missing')
          }
          b.append(make('span', '', label(value)))
          const note = !available
            ? unavailableNote(matches)
            : priced && !visual
              ? money(price)
              : ''
          if (note) {
            const small = make('small', '', note)
            small.id = 'note-' + b.dataset.choice
            b.append(small)
            b.setAttribute('aria-describedby', small.id)
          }
          b.onclick = () => choose(i, value)
          grid.append(b)
        })
        field.append(grid)
      }
      fragment.append(field)
    })
    container.replaceChildren(fragment)
  }

  function notice(text) {
    byId('notice').textContent = text
    byId('notice').hidden = !text
  }
  function updateSummary() {
    const verified = data.state === 'verified_offer' && !busy && exact()?.id === data.variant_id
    const allGone = !rows.some((r) => r.available)
    const missing = options.filter((_, i) => picks[i] === null)
    const pending = busy && exact()
    const prompt = missing.length === 1 ? 'Choose ' + missing[0].name.toLowerCase() : 'Choose your options'
    byId('badge').toggleAttribute('hidden', !verified)
    byId('summary').classList.toggle('verified', verified)
    const listed = range(rows.filter((r) => match(r, picks)))
    byId('meta').textContent = verified ? money(data.unit_minor) : listed
    byId('meta').append(make('span', '', 'Qty 1'))
    byId('status').textContent = verified
      ? 'In stock · Price verified'
      : pending
        ? 'Verifying price and stock…'
        : allGone
          ? 'Not available'
          : exact()
            ? 'Offer needs a fresh check'
            : ''
    byId('status').parentElement.hidden = !byId('status').textContent
    byId('amount').textContent = verified ? money(data.unit_minor) : ''
    byId('option').textContent = exact()
      ? picks.map(label).join(' · ') + ' × 1'
      : allGone
        ? 'This product is not available through checkout right now.'
        : ''
    byId('time').textContent = verified
      ? 'Item subtotal · Valid until ' + new Date(data.expires_ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : ''
    approve.disabled = busy || allGone || (!verified && !exact())
    // One action: approving the verified item IS "Continue to checkout" (no interstitial).
    approve.textContent = verified
      ? 'Continue to checkout'
      : busy
        ? pending
          ? 'Checking offer…'
          : 'Saving selection…'
        : allGone
          ? 'Unavailable'
          : exact()
            ? 'Recheck offer'
            : prompt
  }

  function finish(title, message, retry = '', next) {
    clearTimeout(expiry)
    byId('screen').hidden = true
    byId('finish').hidden = false
    byId('loading').hidden = true
    document.querySelector('#finish h2').textContent = title
    document.querySelector('#finish p').textContent = message
    byId('retry').textContent = retry
    byId('retry').hidden = !retry
    byId('finishToBrowser').hidden = true
    const link = byId('next')
    link.hidden = !next
    link.removeAttribute('href')
    if (next) {
      link.href = next.url
      link.textContent = next.label
    }
    const summary = byId('summaryText')
    summary.hidden = true
    if (next && data && Number.isSafeInteger(data.unit_minor)) {
      const line = make('div', 'review-line')
      const image = byId('photo')
      if (!image.hidden && image.complete && image.naturalWidth) {
        const thumb = make('img')
        thumb.src = image.src
        thumb.alt = ''
        line.append(thumb)
      }
      const details = make('div', 'details')
      details.append(make('strong', '', data.name), make('p', '', (data.option ? label(data.option) : picks.map(label).join(' · ')) + ' × 1'))
      line.append(details, make('span', '', money(data.unit_minor)))
      summary.replaceChildren(line)
      summary.hidden = false
    }
    if (next) link.focus()
    else byId('finish').focus()
  }

  function checkoutOnly(url) {
    // The checkout page under its buyer-facing path (gw#2730) or the one links carried before it.
    return typeof url === 'string' && (url.startsWith(location.origin + '/agenpaz/p/') || url.startsWith(location.origin + '/agenpas/p/'))
  }

  const REFUSAL_COPY = {
    price_mismatch: 'The price for this option just changed. Check it again.',
  }
  // Said whichever step was refused, a pick's price check or the approval. "That option": after a refused pick the page
  // may show the offer the buyer already held, for another option.
  const REFUSED_BECAUSE = {
    // The buyer's other purchase of this item was paid or may have been: choosing again would be a second order.
    purchase_in_progress: 'You may already have an order for this item. Check it in your chat before ordering it again.',
    // Our own limit on how often a store is checked, not an answer about the option: every option would get it.
    store_check_rate_limited: "We can't check this store again just yet. Please try that option again in about 10 minutes.",
    amount_over_limit: 'That option costs more than checkout can take right now. Choose another.',
  }
  // In an agent's app, the checkout page gets the marker too: that is where the card and passkey screens are, so its
  // own "Open in your browser" fallback appears there (gw: the checkout page's in-app row).
  function forCheckout(url) {
    if (auth.inApp !== true) return url
    const u = new URL(url)
    u.searchParams.set('in_app', '1')
    return u.toString()
  }
  function render(result, action, feedback) {
    if (result.state === 'checkout' && checkoutOnly(result.url)) {
      const next = { url: forCheckout(result.url), label: 'Continue to checkout' }
      finish('Item approved', 'Review delivery, taxes and the final total before paying. No charge has been made.', '', next)
      offerBrowser(byId('finishToBrowser'))
      // Straight on after the tap (the one action); a returning buyer taps the link.
      if (action === 'approve') location.assign(next.url)
      return
    }
    if (result.state === 'closed' && result.closed_by === 'chat')
      return finish('Continue in your chat', 'Your order for this item was started in the chat. Open its checkout link there.')
    if (result.state === 'closed') return finish('Selection canceled', 'No order was placed.')
    if (result.state === 'expired') return finish('Link expired', 'Ask your agent for a new link.')
    if (result.state === 'check_status') {
      finish(
        'Check your purchase status',
        'We are confirming your checkout. Check again in a moment. Do not start another order.',
        'Check status',
      )
      return offerBrowser(byId('finishToBrowser'))
    }
    if (!['choose_variant', 'verified_offer'].includes(result.state))
      return finish('Selection unavailable', 'Return to your agent to check this request.')
    data = result
    data.expires_ms = (result.offer_expires_at || 0) * 1000
    options = data.model.axes
    const map = new Map(data.choices.map((v) => [v.id, v]))
    rows = data.model.rows.map((v) => {
      const c = map.get(v.id) || { id: v.id, title: v.values.join(' / '), available: false }
      // Sold out, or in stock but not available through checkout (`checkout: false`): neither can be chosen.
      return { ...c, values: v.values, available: c.available && c.checkout !== false, blocked: c.available && c.checkout === false }
    })
    picks = Array.isArray(data.picks) && data.picks.length === options.length ? data.picks.slice() : options.map(() => null)
    if (data.state === 'verified_offer') {
      const chosen = data.model.rows.find((r) => r.id === data.variant_id)
      if (chosen) picks = chosen.values.slice()
    }
    if (result.changed) feedback = 'The store changed this product. Please choose again.'
    if (result.refused) feedback = REFUSAL_COPY[result.refused.reason] || 'That option is not available through checkout right now. Choose another.'
    if (result.review_required) feedback = 'Checkout could not open that option. Please choose again.'
    if (result.refused && REFUSED_BECAUSE[result.refused.reason]) feedback = REFUSED_BECAUSE[result.refused.reason]
    // Not over a refused pick (it names its option): the held offer ran out too, but the buyer asked about another one.
    if (result.expired_offer && !(result.refused && (result.refused.variant_id || REFUSED_BECAUSE[result.refused.reason]))) feedback = 'Your offer expired. Recheck it before continuing.'
    const hint = rows.find((c) => c.id === data.suggested)
    // Once: an answer that refused a pick is not asked again.
    const fromChat = data.chosen_in_chat === true && !result.refused
    const offered = fromChat && hint?.available
    // The chat moving the selection raises its version. A refused call (409) that left it as it was must not start a round
    // of store reads and price checks without a tap.
    const key = data.version + ' ' + data.suggested
    const ask = offered && asked !== key
    if (offered) picks = hint.values.slice()
    else if (fromChat && !feedback) feedback = 'The option from your chat isn’t available here. Please choose another.'
    byId('name').textContent = data.name
    byId('merchant').textContent = data.merchant
    byId('hint').hidden = !hint || picks.some((v) => v !== null)
    if (hint) byId('hint').textContent = (data.chosen_in_chat ? 'From your chat · ' : 'From your link · ') + label(hint.title) + (hint.available ? '' : ' · ' + unavailableNote([hint]))
    byId('loading').hidden = true
    byId('finish').hidden = true
    byId('screen').hidden = false
    offerBrowser(byId('toBrowser'))
    groups()
    const matching = rows.filter((r) => match(r, picks))
    const preview =
      exact() ||
      (picks.some((value) => value !== null) && matching[0]?.photo && matching.every((r) => r.photo === matching[0].photo)
        ? matching[0]
        : null)
    showImage(preview?.id ?? null)
    notice(feedback)
    updateSummary()
    // Queued: the call that brought this answer ends first.
    if (ask)
      Promise.resolve().then(() => {
        if (busy || data !== result) return
        asked = key
        send('select', { variant_id: hint.id }, feedback)
      })
    if (result.state === 'verified_offer') {
      expiry = setTimeout(
        () => {
          if (busy) return
          data.state = 'choose_variant'
          notice('Your offer expired. Recheck it before continuing.')
          updateSummary()
        },
        Math.max(0, Math.min(2147483647, data.expires_ms - Date.now())),
      )
    }
  }

  async function send(action, fields = {}, feedback = '') {
    if (busy) return
    const focused = document.activeElement?.dataset?.choice
    busy = true
    approving = action === 'approve'
    clearTimeout(expiry)
    const body = action === 'read' || !data ? { action: 'read' } : { action, version: data.version, ...fields }
    byId('groups').inert = true
    approve.disabled = true
    byId('retry').disabled = true
    if (action === 'approve') approve.textContent = 'Rechecking your item…'
    if (data && (action === 'draft' || action === 'select')) {
      notice('')
      updateSummary()
    }
    try {
      const result = await request(body)
      busy = false
      staleRetry = false
      render(result, action, feedback)
    } catch (err) {
      busy = false
      const status = err && err.status
      if (status === 401) finish('Link expired', 'This link has expired or is not valid. Ask your agent for a new link.')
      else if (status === 409 && !staleRetry) {
        // Another tab or a store change moved the selection on: show it as it is now.
        staleRetry = true
        return send('read', {}, 'This selection changed. Please check it again.')
      } else if (approving) {
        finish(
          'Check your purchase status',
          'We could not confirm the handoff to checkout. Check again before starting another order.',
          'Check status',
        )
        offerBrowser(byId('finishToBrowser'))
      }
      else finish('Couldn’t load the selection', 'Check your connection and try again.', 'Try again')
    } finally {
      busy = false
      approving = false
      byId('groups').inert = false
      byId('retry').disabled = false
      if (focused && document.activeElement === document.body)
        byId('groups').querySelector('[data-choice="' + focused + '"]')?.focus({ preventScroll: true })
    }
  }

  // The buyer comes back from the chat to a page that stayed open: show the selection as it is now, if it moved. Quiet: the
  // page stays as it is when nothing moved, on any failure, and when the buyer has tapped something meanwhile.
  async function comeBack() {
    if (document.visibilityState !== 'visible' || busy || !data || !('chosen_in_chat' in data) || byId('screen').hidden) return
    const shown = data
    try {
      const result = await request({ action: 'read' })
      if (busy || data !== shown || result.version === shown.version) return
      clearTimeout(expiry)
      render(result, 'read', '')
    } catch {
      /* the next tap says what is wrong */
    }
  }

  async function start() {
    if (!SEL || (!auth.launch && !auth.session)) {
      return finish('Link not valid', 'Open the link your agent sent, or ask your agent for a new one.')
    }
    busy = true
    try {
      const result = auth.session ? await request({ action: 'read' }) : await open()
      busy = false
      render(result, 'open', '')
    } catch (err) {
      busy = false
      if (err && err.status === 401) finish('Link expired', 'This link has expired or is not valid. Ask your agent for a new link.')
      else finish('Couldn’t load the selection', 'Check your connection and try again.', 'Try again')
    }
  }

  // ---- Open in your browser (step 6) ----------------------------------------------------------------------------
  function offerBrowser(button) {
    button.hidden = auth.inApp !== true
  }
  const TRANSFER_PREFIX = location.origin + '/agenpaz/s/' + SEL + '#s='
  let transferGeneration = 0,
    transferTimer,
    copiedTimer
  function transferState({ status = '', url = '', retry = false }) {
    byId('transferStatus').textContent = status
    byId('transferUrl').value = url
    byId('copyRow').hidden = !url
    const link = byId('openBrowser')
    link.hidden = !url
    if (url) link.href = url
    else link.removeAttribute('href')
    byId('transferRetry').hidden = !retry
    byId('copy').textContent = 'Copy'
    byId('copy').classList.remove('copied')
  }
  function linkExpiry(url) {
    // The token's own expiry (`v1.<payload>.<mac>`): at most 5 minutes, sooner when the selection ends first.
    try {
      const payload = url.slice(TRANSFER_PREFIX.length).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
      const exp = JSON.parse(atob(payload)).exp
      if (Number.isSafeInteger(exp)) return exp * 1000
    } catch {
      /* fall back to the 5 minutes the server gives */
    }
    return Date.now() + 5 * 60 * 1000
  }
  async function getTransferLink() {
    const generation = ++transferGeneration
    clearTimeout(transferTimer)
    transferState({ status: 'Getting a link…' })
    try {
      const result = await request({ action: 'transfer' })
      if (generation !== transferGeneration) return
      if (!result || result.state !== 'transfer' || typeof result.url !== 'string' || !result.url.startsWith(TRANSFER_PREFIX))
        throw Error('Transfer unavailable')
      transferState({ url: result.url })
      transferTimer = setTimeout(
        () => {
          if (generation === transferGeneration) transferState({ status: 'This link expired.', retry: true })
        },
        Math.max(0, Math.min(2147483647, linkExpiry(result.url) - Date.now())),
      )
    } catch (err) {
      if (generation !== transferGeneration) return
      transferState({
        status:
          err && err.status === 401
            ? 'This selection’s link has expired. Ask your agent for a new link.'
            : 'Couldn’t get a link. Check your connection and try again.',
        retry: !(err && err.status === 401),
      })
    }
  }
  function openTransfer() {
    byId('transfer').showModal()
    getTransferLink()
  }
  function closeTransfer() {
    transferGeneration++
    clearTimeout(transferTimer)
    clearTimeout(copiedTimer)
    transferState({}) // the link leaves the page with the sheet
  }
  async function copyLink() {
    const input = byId('transferUrl')
    const url = input.value
    if (!url) return
    let copied = false
    try {
      await navigator.clipboard.writeText(url)
      copied = true
    } catch {
      // Embedded views often have no clipboard API: select the text and try the older command.
      input.focus()
      input.select()
      try {
        copied = document.execCommand('copy')
      } catch {
        copied = false
      }
    }
    if (input.value !== url) return
    if (!copied) {
      input.focus()
      input.select()
      byId('transferStatus').textContent = 'Press and hold the link to copy it.'
      return
    }
    byId('copy').textContent = 'Copied'
    byId('copy').classList.add('copied')
    byId('transferStatus').textContent = 'Link copied. Paste it into Safari or Chrome.'
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      byId('copy').textContent = 'Copy'
      byId('copy').classList.remove('copied')
    }, 2500)
  }
  byId('toBrowser').onclick = openTransfer
  byId('finishToBrowser').onclick = openTransfer
  byId('copy').onclick = copyLink
  byId('transferRetry').onclick = getTransferLink
  byId('notNow').onclick = () => byId('transfer').close()
  byId('transfer').addEventListener('close', closeTransfer)

  document.addEventListener('visibilitychange', comeBack)

  approve.onclick = () => {
    if (data.state === 'verified_offer' && data.variant_id === exact()?.id) send('approve', { confirmed: true })
    else if (exact()) send('select', { variant_id: exact().id })
  }
  byId('retry').onclick = () => (data ? send('read') : start())
  byId('zoom').onclick = () => {
    byId('enlarged').src = byId('photo').src
    byId('enlarged').alt = byId('photo').alt
    byId('lightbox').showModal()
  }
  byId('dismiss').onclick = () => byId('lightbox').close()
  // An iPhone draws a button's pressed state (`:active`, select.css) only on a page that listens for touches.
  document.addEventListener('touchstart', () => {}, { passive: true })
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && data) send('read')
  })
  start()
})()
