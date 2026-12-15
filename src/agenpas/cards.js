'use strict';

/**
 * The chat card: what a chat app draws when an assistant posts an AgenPaz link.
 *
 * Its picture says what the buyer does there, in the words the page itself uses for that step ("Approve your
 * purchase"). iMessage shows only the picture, the title and the domain (never the description), so the picture
 * carries the step and the title carries the purchase. Each picture follows the payment-card format chat users know
 * (Link's): a light brand field, the step as a big headline at the bottom left, and the unchanged lockup on a small
 * white pill at the top right. The pictures are a fixed set, one per step, with nothing
 * about any one purchase in them: they can be cached under a stable URL, and the same few cards repeat across
 * purchases. New artwork gets a new file name, so chat apps that cache images by URL fetch the new one.
 */

const CARDS = Object.freeze({
  review: Object.freeze({ headline: 'Review your purchase', file: 'agenpaz-card-review-1200x630.png' }),
  approve: Object.freeze({ headline: 'Approve your purchase', file: 'agenpaz-card-approve-1200x630.png' }),
  'add-card': Object.freeze({ headline: 'Add a card', file: 'agenpaz-card-add-card-1200x630.png' }),
  address: Object.freeze({ headline: 'Where should we send it?', file: 'agenpaz-card-address-1200x630.png' }),
  bank: Object.freeze({ headline: 'Confirm with your bank', file: 'agenpaz-card-bank-1200x630.png' }),
  pay: Object.freeze({ headline: 'Review and pay', file: 'agenpaz-card-pay-1200x630.png' }),
  done: Object.freeze({ headline: 'Your order is placed', file: 'agenpaz-card-done-1200x630.png' }),
});

/** The page's screens that ask the buyer to do something, and the card each gets. Every other screen: `review`. */
const SCREEN_CARDS = Object.freeze({
  approve: 'approve',
  choose_card: 'approve',
  add_card: 'add-card',
  shipping_address: 'address',
  authenticate: 'bank',
  shop_sign_in: 'pay',
  shop_pay_review: 'pay',
  done: 'done',
});

const DEFAULT_STEP = 'review';

function isCardStep(step) {
  return typeof step === 'string' && Object.prototype.hasOwnProperty.call(CARDS, step);
}

/** The card for a step; an unknown or missing step gets the general one. */
function cardFor(step) {
  return isCardStep(step) ? { step, ...CARDS[step] } : { step: DEFAULT_STEP, ...CARDS[DEFAULT_STEP] };
}

function cardStepForScreen(screen) {
  return typeof screen === 'string' && Object.prototype.hasOwnProperty.call(SCREEN_CARDS, screen)
    ? SCREEN_CARDS[screen] : DEFAULT_STEP;
}

/**
 * The step a link minted now would open on: the page's own projection, with the same switches the page reads, so
 * the card names the screen the buyer will see. Anything it cannot read gets the general card, never an error.
 */
function cardStepForPurchase(purchase, { purchaseId, env = process.env } = {}) {
  try {
    const { projectPurchaseView } = require('./view');
    const { viewFlags } = require('./config');
    return cardStepForScreen(projectPurchaseView(purchase, { purchaseId, ...viewFlags(env) }).screen);
  } catch {
    return DEFAULT_STEP;
  }
}

const CARD_FILES = Object.freeze(Object.values(CARDS).map((card) => card.file));

/**
 * Pictures no new link names, still served byte for byte: a chat app keeps a posted card's HTML, and may fetch its
 * picture again long after the link itself has expired. The single card picture used from 12-12 until the step
 * cards. Retire it in its own change, once cards posted before then no longer matter.
 */
const LEGACY_FILES = Object.freeze(['agenpaz-link-preview-1200x630-white.png']);

/** Every chat-card picture the AgenPaz host serves (PNG, displayable cross-origin). */
const SERVED_FILES = Object.freeze([...CARD_FILES, ...LEGACY_FILES]);

module.exports = { CARDS, CARD_FILES, LEGACY_FILES, SERVED_FILES, DEFAULT_STEP, SCREEN_CARDS, cardFor, cardStepForPurchase, cardStepForScreen, isCardStep };
