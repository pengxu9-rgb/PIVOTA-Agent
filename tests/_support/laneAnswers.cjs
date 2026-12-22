'use strict';

// The full envelope of the last search this process answered itself over loopback. The partner doors no longer publish
// the lane's diagnostics, so a test that drives a door and asserts on the lane reads them here, off the
// `/agent/shop/v1/invoke` response the door was given.
function recordLaneAnswers(server) {
  const state = { last: null };
  server.prependListener('request', (req, res) => {
    if (!String(req.url).startsWith('/agent/shop/v1/invoke')) return;
    const chunks = [];
    for (const name of ['write', 'end']) {
      const original = res[name];
      res[name] = function record(chunk, ...rest) {
        if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) chunks.push(Buffer.from(chunk));
        return original.call(this, chunk, ...rest);
      };
    }
    res.on('finish', () => {
      try { state.last = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { state.last = null; }
    });
  });
  return state;
}

module.exports = { recordLaneAnswers };
