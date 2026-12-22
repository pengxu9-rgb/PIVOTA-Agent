'use strict';

// What taking the payment partner's name out of the text tools/list publishes on the UCP door changed, as [now, before]
// pairs: the buyer's `phone_number` and `consent_version` descriptions (create_checkout and update_checkout) and
// create_checkout's own description. A golden test that pins a tools/list body captured before them reverses exactly
// these and compares the rest byte for byte, so any OTHER change still fails it. The lane-dial texts were reworded too;
// no golden pins them, and tests/partner_name_in_agent_text.node.test.cjs reads every one.
const PARTNER_NAME_EDITS = Object.freeze([
  Object.freeze([
    'through our payment partner, it is the recipient phone used',
    'through the Reap payment partner, it is the recipient phone used',
  ]),
  Object.freeze([
    'for a purchase fulfilled through our payment partner (at most 32 characters',
    'for a purchase fulfilled through the Reap payment partner (at most 32 characters',
  ]),
  Object.freeze([
    'Needed only for the payment-partner route: without it',
    'Needed only for the Reap route: without it',
  ]),
  Object.freeze([
    'can be bought through its payment partner: the answer',
    'can be bought through its payment partner Reap: the answer',
  ]),
  Object.freeze([
    "and completes on the payment partner's page, never",
    "and completes on Reap's page, never",
  ]),
]);

/** How often each pair is in the UCP tools/list: the two buyer texts are on create and update, the last two on create. */
const UCP_PARTNER_NAME_COUNTS = Object.freeze([2, 2, 2, 1, 1]);
const NO_PARTNER_NAME_COUNTS = Object.freeze(PARTNER_NAME_EDITS.map(() => 0));

/** The text with every pair reversed (each occurrence), and how many times each was found. */
function revertPartnerNameEdits(text) {
  let body = String(text);
  const found = PARTNER_NAME_EDITS.map(([now, before]) => {
    const parts = body.split(now);
    body = parts.join(before);
    return parts.length - 1;
  });
  return { body, found };
}

module.exports = { PARTNER_NAME_EDITS, UCP_PARTNER_NAME_COUNTS, NO_PARTNER_NAME_COUNTS, revertPartnerNameEdits };
