'use strict';

// Pure preview for a one-file review. No service calls, file writes or credentials.
const { startOf } = require('../src/config/measurementWindow');
const previous = require('../src/config/measurementWindow.json');
function preview(args, current = previous, now = Date.now()) {
  if (args.length === 1 && args[0] === 'off') {
    return { measurement:'off', environment:null, startsAt:null };
  }
  if (current.measurement !== 'off') throw Error('Restore the off manifest before proposing another window.');
  const [measurement, environment, startsAt] = args;
  const plan = { measurement, environment, startsAt };
  if (args.length !== 3 || !(startOf(plan) > now)) {
    throw Error('Choose hosted-relevance or recommendation-prices, staging or production, and a future UTC start YYYY-MM-DDTHH:mm:00Z.');
  }
  return plan;
}
if (require.main === module) {
  try { console.log(JSON.stringify(preview(process.argv.slice(2)))); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
module.exports = { preview };
