'use strict';

const { readPromotion } = require('../services/agenpazPromotion');

// The existing inspector proves one US/USD item. Read only short, visible banners
// on that page. Ignore unfamiliar terms rather than dropping their restrictions.
// This callback runs in the isolated browser and must not close over any state.
function bannerHints(nodes) {
  const offers = [];
  const cents = s => {
    const [whole, fraction = ''] = s.split('.');
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  };
  for (const node of nodes.slice(0, 40)) {
    if (offers.length === 8) break;
    if (node.closest('[hidden],[aria-hidden="true"],del,s,form,[class*="review"],[class*="recommend"]')) continue;
    const text = node.innerText;
    if (!text || text.length > 160) continue;
    const line = text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!]$/, '');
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
  return offers;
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
