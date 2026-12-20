'use strict';

const { readPromotion } = require('../services/agenpazPromotion');

// The existing inspector proves one US/USD item. Read only short, visible banners
// on that page. Ignore unfamiliar terms rather than dropping their restrictions.
// This callback runs in the isolated browser and must not close over any state.
function bannerHints(nodes) {
  // Never truncate before looking for conflicting conditions.
  if (nodes.length > 40) return [];
  const offers = [];
  const cents = s => {
    const [whole, fraction = ''] = s.split('.');
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  };
  const skip = '[hidden],[inert],[aria-hidden="true" i],[aria-describedby],del,s,strike,form,nav,[role="navigation"],'
    + '[role="menu"],[role="dialog"],[data-product-id],[data-variant-id],[data-sku],[itemprop],[itemscope],'
    + 'time,[data-expiry],[data-expires],[data-expires-at],[data-end-date],[data-valid-through],'
    + '[data-coupon],[data-code],[data-subscription]';
  const excluded = /review|testimonial|recommend|related|upsell|cross[-_ ]?sell|markdown|price|sale[-_ ]?badge|expired|sr-only|visually-hidden/i;
  const normalized = text => text.toLowerCase().replace(/\s+/g, ' ').trim();
  const visible = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
  for (const node of nodes) {
    // A nested heading alone may omit the threshold or audience in the
    // outer banner. Read at most one complete advertisement per container.
    if (nodes.some(parent => parent !== node && parent.contains(node)) || node.closest(skip) || node.querySelector(skip)) continue;
    if (!visible(node)) continue;
    const children = node.querySelectorAll('*');
    if (children.length > 12 || [...children].some(el => !/^(?:B|STRONG|EM|SPAN|P|BR|I)$/.test(el.tagName) || !visible(el))) continue;
    if (node.nextElementSibling?.matches('small,sup,time,[class*="disclaimer" i],[class*="terms" i]')) continue;
    const context = [node, ...children];
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (context.length > 40) break;
      context.push(parent);
    }
    if (context.length > 40 || context.some(el => excluded.test(el.id + ' ' + el.className)
      || el.ownerDocument.defaultView.getComputedStyle(el).textDecorationLine.includes('line-through'))) continue;
    const text = node.innerText;
    if (!text || text.length > 160 || node.textContent.length > 200
        || normalized(node.textContent) !== normalized(text)) continue;
    const line = normalized(text).replace(/[.!]$/, '');
    const shipping = /^free (?:standard )?(?:shipping|delivery)(?: on)?(?: orders)?(?: (over|above|of|at least))? (?:us ?\$|\$|usd ?)([0-9]{1,7}(?:\.[0-9]{1,2})?)(\+| or more)?$/.exec(line);
    const savings = /^(?:buy ([0-9]{1,4})\+?,? (?:get )?)?([0-9]{1,3}(?:\.[0-9]{1,2})?)% off$/.exec(line);
    let hint;
    if (shipping) {
      const strict = ['over', 'above'].includes(shipping[1]);
      if (strict && shipping[3]) continue;
      hint = { kind: 'free_shipping', threshold_minor: cents(shipping[2]),
        boundary: strict ? 'exclusive' : shipping[3] || shipping[1] === 'at least' ? 'inclusive' : 'unknown' };
    } else if (savings) {
      hint = { kind: 'percent_off', percent_bps: cents(savings[2]) };
      if (savings[1]) hint = { ...hint, kind: 'quantity', minimum_quantity: Number(savings[1]) };
    } else if (/^(?:buy one get one free|bogo free)$/.test(line)) {
      hint = { kind: 'bogo', minimum_quantity: 1 };
    } else if (line === 'free gift with purchase') {
      hint = { kind: 'gift', restrictions: ['noncash'] };
    } else {
      continue;
    }
    if (!offers.some(o => JSON.stringify(o) === JSON.stringify(hint))) offers.push(hint);
  }
  // Do not choose among contradictory shipping minimums. An ambiguous
  // equality rule for the same minimum is represented by the existing enum.
  const shipping = offers.filter(o => o.kind === 'free_shipping');
  if (shipping.length > 1) {
    const other = offers.filter(o => o.kind !== 'free_shipping');
    if (shipping.every(o => o.threshold_minor === shipping[0].threshold_minor)) {
      other.unshift({ ...shipping[0], boundary: 'unknown' });
    }
    return other.slice(0, 8);
  }
  return offers.slice(0, 8);
}

async function inspectPromotions(page) {
  try {
    const banners = page.locator('[role="banner"],[data-promotion],[class*="announcement"],[class*="promo-banner"],[class*="shipping-banner"]');
    const offers = await banners.filter({ visible: true }).evaluateAll(bannerHints);
    // Treat even this closed projection as untrusted. A hostile DOM cannot
    // supply raw text, coupon codes or arbitrary keys on the signed service hop.
    return readPromotion({ status: 'conditional', checkout_verified: false, currency: 'USD', offers }, 'USD')?.offers;
  } catch {
    return undefined;
  }
}

module.exports = { inspectPromotions };
