'use strict';

// A server for a door harness, on 127.0.0.1 and a port the kernel picks, held from before src/server loads.
//
// WHY NOT supertest(app). supertest 7 listens with listen(0), which binds every address, and then connects to
// 127.0.0.1. macOS lets another process hold 127.0.0.1:<the same port>, and the connection goes to that process,
// because its address is the more specific one. So now and then a test reads a stranger's answer (usually a 404).
// Handed a server that is already listening, supertest uses it as it is; and no stranger can hold an address and
// port this process holds.
//
// WHY NOT A FIXED PORT. Two runs on one machine collide on it.
//
// WHY THE PORT MUST EXIST BEFORE src/server IS LOADED: it reads PORT at load, for its own loopback calls. The
// harnesses are built synchronously at the top of CommonJS files, and server.listen(0, host) is asynchronous even for
// an IP address (it goes through dns.lookup), so there would be no port to set yet. `_listen2` is the synchronous
// half of that same call. It is Node's internal name: if a Node version drops it, every harness fails here, at once.

const assert = require('node:assert/strict');
const http = require('node:http');

/** A server listening on 127.0.0.1:<kernel's choice>, with no handler yet. It does not keep the process alive. */
function holdLoopbackPort() {
  const server = http.createServer();
  server._listen2('127.0.0.1', 0, 4, 511);
  const port = loopbackPort(server);
  server.unref();
  return { server, port };
}

/** The port `server` listens on, if it listens on 127.0.0.1 and nothing wider. Every request goes through this. */
function loopbackPort(server) {
  const at = server && server.listening ? server.address() : null;
  assert.ok(at, 'the harness server is not listening: supertest would open its own, on every address');
  assert.equal(at.address, '127.0.0.1', 'a harness server must be bound to 127.0.0.1 and nothing wider');
  return at.port;
}

/** supertest on a harness server, never on a bare app. */
function requestTo(server) {
  loopbackPort(server);
  return require('supertest')(server);
}

const held = new WeakMap();
/** The one server for `app`, for a harness that is handed an app it did not load. */
function serverFor(app) {
  if (!held.has(app)) {
    const { server } = holdLoopbackPort();
    server.on('request', app);
    held.set(app, server);
  }
  return held.get(app);
}

module.exports = { holdLoopbackPort, loopbackPort, requestTo, serverFor };
