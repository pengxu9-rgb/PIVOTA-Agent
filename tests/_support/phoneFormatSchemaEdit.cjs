'use strict';

// What stating the phone format changed in the text tools/list publishes on the UCP door, as [now, before] pairs: the
// buyer's and the destination's `phone_number` descriptions, on create_checkout and on update_checkout. A golden test
// that pins a tools/list body captured before them reverses exactly these and compares the rest byte for byte, so any
// OTHER change still fails it.
const PHONE_FORMAT_EDITS = Object.freeze([
  Object.freeze([
    'it is the recipient phone used if the destination carries none, in the same international format."',
    'it is the recipient phone used if the destination carries none."',
  ]),
  Object.freeze([
    "Recipient phone, carried with the address, in international format for every country: '+', the country code, then the number (e.g. '+14155550100', '+6561234567'). Ask the buyer for the country code if it is missing; do not guess it.\"",
    'Recipient phone, carried with the address."',
  ]),
]);

/** The text with both descriptions reversed (each occurrence), and how many times each was found. */
function revertPhoneFormatEdits(text) {
  let body = String(text);
  const found = PHONE_FORMAT_EDITS.map(([now, before]) => {
    const parts = body.split(now);
    body = parts.join(before);
    return parts.length - 1;
  });
  return { body, found };
}

module.exports = { PHONE_FORMAT_EDITS, revertPhoneFormatEdits };
