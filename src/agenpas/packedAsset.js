'use strict';

/**
 * A buyer page's script, style or logo in the smallest form the browser takes: compressed once, when the files are loaded.
 * The checkout script is some 150 KB as it stands and 40 KB like this, and the page draws nothing before it is there.
 */
const zlib = require('node:zlib');

/** 5: smaller than gzip's best in a third of its time (5 ms for the largest file, on the first request only). */
const BROTLI = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } };

function pack(body) {
  return Object.freeze({ identity: body, br: zlib.brotliCompressSync(body, BROTLI), gzip: zlib.gzipSync(body, { level: 9 }) });
}

/** 200 with the file, in the encoding this request accepts. The caller has set its type and how long it may be kept. */
function sendPacked(req, res, file) {
  const encoding = ['br', 'gzip'].find((name) => req.acceptsEncodings(name));
  res.vary('Accept-Encoding');
  if (encoding) res.setHeader('Content-Encoding', encoding);
  return res.status(200).send(file[encoding || 'identity']);
}

module.exports = { pack, sendPacked };
