'use strict';

// Print a Playwright CLI run-code function. Run it in the existing guest tab.
// This fixed reference quote is an assertion, never a source of merchant pricing.
const { pinSparkFunReview } = require('../../src/services/magentoSessionReview');
const expected = {
  merchant: 'www.sparkfun.com', currency: 'USD', item: 'LED - Basic Red 5mm', quantity: 1,
  shippingMethod: 'UPS® - UPS® Ground', subtotal: 50, shipping: 932, tax: 5, total: 987,
};

process.stdout.write(`async page => {
  ${pinSparkFunReview.toString()}
  const session = await pinSparkFunReview(page, ${JSON.stringify(expected)});
  try {
    const verified = await session.check();
    return { verified, status: 'review_only', payment_attempted: false };
  } finally {
    await session.close();
  }
}`);
