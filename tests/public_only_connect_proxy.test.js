'use strict';

const { parseConnectAuthority, resolvePublicConnectTarget } = require('../src/services/publicOnlyConnectProxy');
const { createCommerceStorefrontAudit } = require('../src/services/commerceStorefrontAudit');
const { createPublicOnlyConnectProxy } = require('../src/services/publicOnlyConnectProxy');

test('accepts only HTTPS CONNECT authorities with a public hostname and port 443', () => {
  expect(parseConnectAuthority('merchant.example:443')).toEqual({ hostname: 'merchant.example', port: 443 });
  expect(parseConnectAuthority('merchant.example:8443')).toBeNull();
  expect(parseConnectAuthority('127.0.0.1:443')).toBeNull();
  expect(parseConnectAuthority('localhost:443')).toBeNull();
});

test('rejects DNS answers containing a private address instead of selecting a public sibling', async () => {
  await expect(resolvePublicConnectTarget('merchant.example:443', {
    lookup: async () => [{ address: '203.0.113.10' }, { address: '10.0.0.5' }],
  })).resolves.toBeNull();
  await expect(resolvePublicConnectTarget('merchant.example:443', {
    lookup: async () => [{ address: '8.8.8.8' }],
  })).resolves.toEqual({ hostname: 'merchant.example', port: 443, address: '8.8.8.8' });
});

test('pins CONNECT to the validated public IP, so a later DNS answer cannot rebind Chromium', async () => {
  const upstream = Object.assign(new (require('node:events').EventEmitter)(), {
    setTimeout: jest.fn(), pipe: jest.fn(), destroy: jest.fn(), write: jest.fn(),
  });
  const connect = jest.fn().mockReturnValue(upstream);
  const client = Object.assign(new (require('node:events').EventEmitter)(), {
    end: jest.fn(), write: jest.fn(), pipe: jest.fn(),
  });
  const proxy = createPublicOnlyConnectProxy({ lookup: async () => [{ address: '8.8.8.8' }], connect });
  proxy.server.emit('connect', { url: 'merchant.example:443' }, client, Buffer.alloc(0));
  await new Promise((resolve) => setImmediate(resolve));
  expect(connect).toHaveBeenCalledWith({ host: '8.8.8.8', port: 443 });
  upstream.emit('connect');
  expect(client.write).toHaveBeenCalledWith('HTTP/1.1 200 Connection Established\r\n\r\n');
  expect(client.pipe).toHaveBeenCalledWith(upstream);
  expect(upstream.pipe).toHaveBeenCalledWith(client);
});

test('launches Chromium through the connection-bound proxy instead of direct merchant DNS', async () => {
  const proxy = { start: jest.fn().mockResolvedValue({ server: 'http://127.0.0.1:32123' }), close: jest.fn().mockResolvedValue() };
  const page = {
    goto: jest.fn().mockResolvedValue(), url: () => 'https://merchant.example/product/a',
    on: jest.fn(),
    locator: () => ({
      count: jest.fn().mockResolvedValue(0),
      first: () => ({ getAttribute: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0), isVisible: jest.fn() }),
      innerText: jest.fn().mockResolvedValue(''),
    }),
    getByRole: () => ({ count: jest.fn().mockResolvedValue(0), first: () => ({ isVisible: jest.fn().mockResolvedValue(false) }) }),
  };
  const context = { route: jest.fn().mockResolvedValue(), newPage: jest.fn().mockResolvedValue(page) };
  const browser = { newContext: jest.fn().mockResolvedValue(context), close: jest.fn().mockResolvedValue() };
  const playwright = { chromium: { launch: jest.fn().mockResolvedValue(browser) } };
  const audit = createCommerceStorefrontAudit({ playwright, validateUrl: async () => ({ ok: true }), connectProxyFactory: () => proxy });
  await expect(audit.audit({ targetUrl: 'https://merchant.example/product/a' })).resolves.toMatchObject({ verification_status: 'succeeded' });
  expect(playwright.chromium.launch).toHaveBeenCalledWith(expect.objectContaining({ proxy: { server: 'http://127.0.0.1:32123' } }));
  expect(proxy.close).toHaveBeenCalled();
});

describe('close() with real sockets', () => {
  const net = require('node:net');
  const listen = (server) => new Promise((r) => { server.listen(0, '127.0.0.1', () => r(server.address().port)); });
  const within = (promise, ms) => { let t; return Promise.race([promise.then(() => 'closed'), new Promise((r) => { t = setTimeout(() => r('still open'), ms); })]).finally(() => clearTimeout(t)); };

  /** One open tunnel through the proxy to a local far side. */
  async function tunnel() {
    const far = []; const store = net.createServer({ allowHalfOpen: true }, (s) => { s.on('error', () => {}); far.push(s); });
    const port = await listen(store);
    const proxy = createPublicOnlyConnectProxy({ lookup: async () => [{ address: '8.8.8.8' }], connect: () => net.connect(port, '127.0.0.1') });
    const client = net.connect(Number(new URL((await proxy.start()).server).port), '127.0.0.1');
    client.on('error', () => {});
    const got = []; client.on('data', (d) => got.push(d));
    client.write('CONNECT merchant.example:443 HTTP/1.1\r\nHost: merchant.example:443\r\n\r\n');
    while (!far.length || !Buffer.concat(got).includes('200')) await new Promise((r) => setTimeout(r, 5));
    got.length = 0;
    return { proxy, client, far: far[0], got, end: () => { client.destroy(); far[0].destroy(); store.close(); } };
  }

  test('a reset by the far side is not passed on, so no browser repeats a POST, and close() still ends', async () => {
    const t = await tunnel();
    const gone = new Promise((r) => t.client.once('close', r));
    t.far.resetAndDestroy();
    expect(await within(gone, 300)).toBe('still open');
    expect(await within(t.proxy.close(), 1000)).toBe('closed');
    expect(await within(gone, 1000)).toBe('closed');
    t.end();
  });

  test('a tunnel that neither side closes does not hold close(), and both its ends are closed', async () => {
    const t = await tunnel();
    const farGone = new Promise((r) => t.far.once('close', r)); t.far.resume();
    t.far.once('end', () => t.far.end());
    expect(await within(t.proxy.close(), 1000)).toBe('closed');
    expect(await within(farGone, 1000)).toBe('closed');
    t.end();
  });

  test('a client that resets closes the far side too', async () => {
    const t = await tunnel();
    const farGone = new Promise((r) => t.far.once('close', r)); t.far.resume();
    t.far.once('end', () => t.far.end());
    t.client.resetAndDestroy();
    expect(await within(farGone, 1000)).toBe('closed');
    await t.proxy.close();
    t.end();
  });

  test('a connection that never asked for anything does not hold close()', async () => {
    const proxy = createPublicOnlyConnectProxy();
    const client = net.connect(Number(new URL((await proxy.start()).server).port), '127.0.0.1');
    client.on('error', () => {});
    await new Promise((r) => client.once('connect', () => setTimeout(r, 20)));
    expect(await within(proxy.close(), 1000)).toBe('closed');
    client.destroy();
  });

  test('a client that resets while its name is looked up opens nothing and does no harm', async () => {
    let answer; const connect = jest.fn();
    const proxy = createPublicOnlyConnectProxy({ lookup: () => new Promise((r) => { answer = r; }), connect });
    const client = net.connect(Number(new URL((await proxy.start()).server).port), '127.0.0.1');
    client.on('error', () => {});
    client.write('CONNECT merchant.example:443 HTTP/1.1\r\nHost: merchant.example:443\r\n\r\n');
    while (!answer) await new Promise((r) => setTimeout(r, 5));
    client.resetAndDestroy();
    await new Promise((r) => setTimeout(r, 50));
    answer([{ address: '8.8.8.8' }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(connect).not.toHaveBeenCalled();
    expect(await within(proxy.close(), 1000)).toBe('closed');
  });

  test('a far side that ends normally still delivers its last bytes', async () => {
    const t = await tunnel();
    const body = Buffer.alloc(3 * 1024 * 1024, 7);
    t.client.pause();
    t.far.end(body);
    await new Promise((r) => setTimeout(r, 100));
    const gone = new Promise((r) => t.client.once('end', r));
    t.client.resume();
    expect(await within(gone, 2000)).toBe('closed');
    expect(Buffer.concat(t.got).length).toBe(body.length);
    expect(await within(t.proxy.close(), 1000)).toBe('closed');
    t.end();
  });
});
