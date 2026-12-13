import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { readBody } from '../src/relay/forward.js';
import { createRelayForwarder, createRelayReceiver } from '../src/relay/index.js';
import {
  MAX_AGE_MS,
  RELAY_HEADER,
  RELAY_USER_HEADER,
  decodeRelayUser,
  encodeRelayUser,
  relayKey,
  signRelay,
  verifyRelay,
} from '../src/relay/signature.js';
import { resolveMainTarget } from '../src/relay/target.js';
import { interceptUpgrades } from '../src/util/upgrades.js';

const require = createRequire(import.meta.url);
// lib/web.js requires adapter-core, which ends the process without a js-controller next to the repository
const corePath = require.resolve('@iobroker/adapter-core');
require.cache[corePath] = {
  id: corePath,
  filename: corePath,
  loaded: true,
  exports: { getAbsoluteInstanceDataDir: (namespace) => path.join(os.tmpdir(), namespace) },
};
const KEY = relayKey('secret-of-the-installation', 'homeapp.0');
const silentLog = { warn() {}, info() {}, debug() {}, error() {} };

// --- signature -----------------------------------------------------------------------------------------

test('relayKey depends on the secret and the instance and needs a secret', () => {
  assert.deepEqual(relayKey('a', 'homeapp.0'), relayKey('a', 'homeapp.0'));
  assert.notDeepEqual(relayKey('a', 'homeapp.0'), relayKey('a', 'homeapp.1'));
  assert.notDeepEqual(relayKey('a', 'homeapp.0'), relayKey('b', 'homeapp.0'));
  assert.throws(() => relayKey(undefined, 'homeapp.0'), /secret/);
  assert.throws(() => relayKey('', 'homeapp.0'), /secret/);
});

test('a signature is valid for its request only', () => {
  const request = { method: 'POST', path: '/homeapp/_relay/api/state', user: 'system.user.user' };
  const now = 1_800_000_000_000;
  const signature = signRelay(KEY, request, now);
  assert.equal(verifyRelay(KEY, signature, request, now), true);
  assert.equal(verifyRelay(KEY, signature, { ...request, method: 'post' }, now), true);
  assert.equal(verifyRelay(KEY, signature, { ...request, user: 'system.user.admin' }, now), false);
  assert.equal(verifyRelay(KEY, signature, { ...request, path: '/homeapp/_relay/api/config' }, now), false);
  assert.equal(verifyRelay(KEY, signature, { ...request, method: 'PUT' }, now), false);
  assert.equal(verifyRelay(relayKey('other', 'homeapp.0'), signature, request, now), false);
});

test('a signature expires and must be well-formed', () => {
  const request = { method: 'GET', path: '/homeapp/_relay/', user: 'system.user.admin' };
  const now = 1_800_000_000_000;
  const signature = signRelay(KEY, request, now);
  assert.equal(verifyRelay(KEY, signature, request, now + MAX_AGE_MS), true);
  assert.equal(verifyRelay(KEY, signature, request, now + MAX_AGE_MS + 1), false);
  assert.equal(verifyRelay(KEY, signature, request, now - MAX_AGE_MS - 1), false);
  for (const broken of [undefined, '', 'v1', `v2${signature.slice(2)}`, `${signature}:x`, signature.replace(/:\d+:/, ':x:')]) {
    assert.equal(verifyRelay(KEY, broken, request, now), false, String(broken));
  }
  assert.equal(verifyRelay(KEY, signature, { ...request, user: '' }, now), false);
});

test('the user header survives letters outside Latin-1 and must be the canonical encoding', () => {
  const encoded = encodeRelayUser('system.user.иван');
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.equal(decodeRelayUser(encoded), 'system.user.иван');
  for (const broken of [undefined, '', 'system.user.admin', `${encodeRelayUser('a')}=`, 'YR']) {
    assert.equal(decodeRelayUser(broken), null, String(broken));
  }
});

// --- address of the main web instance ------------------------------------------------------------------

/**
 * A fake adapter object with the given objects.
 *
 * @param {Record<string, unknown>} objects
 * @param {string} [host] host of the web instance that forwards
 */
const adapterWith = (objects, host = 'pi') => ({
  host,
  log: silentLog,
  getForeignObjectAsync: async (id) => objects[id] ?? null,
});

const webInstance = (native, host = 'pi') => ({ type: 'instance', common: { host }, native });

test('resolveMainTarget uses the loopback address on the same host', async () => {
  const adapter = adapterWith({ 'system.adapter.web.0': webInstance({ port: 8082, bind: '0.0.0.0', secure: false }) });
  assert.deepEqual(await resolveMainTarget(adapter, 'web.0'), { protocol: 'http:', host: '127.0.0.1', port: 8082 });
  const v6 = adapterWith({ 'system.adapter.web.0': webInstance({ port: '8443', bind: '::', secure: true }) });
  assert.deepEqual(await resolveMainTarget(v6, 'web.0'), { protocol: 'https:', host: '::1', port: 8443 });
});

test('resolveMainTarget uses the bind address of web if it is a single one', async () => {
  const adapter = adapterWith({ 'system.adapter.web.0': webInstance({ port: 8082, bind: '192.0.2.5' }, 'other') });
  assert.equal((await resolveMainTarget(adapter, 'web.0')).host, '192.0.2.5');
});

test('resolveMainTarget uses the address of another host', async () => {
  const adapter = adapterWith({
    'system.adapter.web.0': webInstance({ port: 8082, bind: '0.0.0.0' }, 'nas'),
    'system.host.nas': { common: { address: ['127.0.0.1', '::1', 'fe80::1', '192.0.2.7'] } },
  });
  assert.equal((await resolveMainTarget(adapter, 'web.0')).host, '192.0.2.7');
  const none = adapterWith({
    'system.adapter.web.0': webInstance({ port: 8082, bind: '' }, 'nas'),
    'system.host.nas': { common: { address: ['127.0.0.1'] } },
  });
  await assert.rejects(resolveMainTarget(none, 'web.0'), /no address/);
});

test('resolveMainTarget refuses a missing instance or one without port', async () => {
  await assert.rejects(resolveMainTarget(adapterWith({}), 'web.3'), /does not exist/);
  const noPort = adapterWith({ 'system.adapter.web.0': webInstance({ bind: '0.0.0.0' }) });
  await assert.rejects(resolveMainTarget(noPort, 'web.0'), /no port/);
});

test('resolveMainTarget does not use the loopback bind address of another host', async () => {
  for (const bind of ['127.0.0.1', '127.0.1.1', 'localhost', '::1', '[::1]']) {
    const adapter = adapterWith({ 'system.adapter.web.0': webInstance({ port: 8082, bind }, 'nas') });
    await assert.rejects(resolveMainTarget(adapter, 'web.0'), /listens only on .*other hosts can not reach/, bind);
  }
  const sameHost = adapterWith({ 'system.adapter.web.0': webInstance({ port: 8082, bind: '127.0.0.1' }) });
  assert.equal((await resolveMainTarget(sameHost, 'web.0')).host, '127.0.0.1');
});

// --- bodies ---------------------------------------------------------------------------------------------

test('readBody takes what a parser of web already read', () => {
  const base = { headers: { 'content-length': '7' }, readableEnded: true };
  assert.deepEqual(readBody({ ...base, rawBody: Buffer.from('{"a":1}') }), Buffer.from('{"a":1}'));
  assert.deepEqual(readBody({ ...base, _body: true, body: { a: 1 } }), Buffer.from('{"a":1}'));
  assert.deepEqual(
    readBody({
      ...base,
      headers: { ...base.headers, 'content-type': 'application/x-www-form-urlencoded' },
      _body: true,
      body: { a: '1', b: 'x y' },
    }),
    Buffer.from('a=1&b=x+y'),
  );
  assert.deepEqual(readBody({ headers: {}, readableEnded: false }), Buffer.alloc(0));
  assert.equal(readBody({ headers: { 'content-length': '5' }, readableEnded: false }), null);
});

// --- forwarding end to end ------------------------------------------------------------------------------

/**
 * Listens on a free port of the loopback interface.
 *
 * @param {http.Server} server
 * @returns {Promise<number>} the port
 */
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return /** @type {import('node:net').AddressInfo} */ (server.address()).port;
}

/**
 * Sends a raw request (e.g. one without Host header, which fetch can not send) and returns the whole answer.
 *
 * @param {number} port
 * @param {string} request
 * @returns {Promise<string>}
 */
async function rawRequest(port, request) {
  const socket = net.connect(port, '127.0.0.1');
  let answer = '';
  socket.on('data', (chunk) => (answer += chunk));
  socket.write(request);
  await once(socket, 'close');
  return answer;
}

/** Cookie of a session at the forwarding web instance. */
const SESSION = 'connect.sid=of-the-forwarder';

/**
 * The main web instance: web's public path /homeapp/_relay with the receiver and the public endpoints of
 * the app in front of a "login" that refuses everything else, and the live push WebSocket at /homeapp/ws.
 */
async function startMain() {
  const app = express();
  app.use(express.json());
  app.get('/api/echo', (req, res) => {
    res.cookie('connect.sid', 'session-of-the-main-web-instance');
    res.json({ url: req.url, baseUrl: req.baseUrl, user: req.user, relayHeader: req.headers[RELAY_HEADER] ?? null });
  });
  app.post('/api/echo', (req, res) => res.json({ body: req.body, user: req.user }));
  app.get('/api/kiosk', (req, res) => res.json({ displays: [], user: req.user }));
  app.get('/stream', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('part1;');
    setTimeout(() => res.end('part2'), 20);
  });
  const receiver = createRelayReceiver({ key: KEY, basePath: '/homeapp/', app });

  const web = express();
  web.use((req, res, next) =>
    req.path === '/homeapp/_relay' || req.path.startsWith('/homeapp/_relay/') ? receiver(req, res, next) : next(),
  );
  const publicEndpoint = (req, res) =>
    res.json({ public: true, authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null });
  web.get('/homeapp/api/health', publicEndpoint);
  web.post('/homeapp/api/kiosk/report', publicEndpoint);
  web.use((_req, res) => res.status(401).send('login required'));
  const server = http.createServer(web);

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => ws.on('message', (data) => ws.send(`echo:${data}`)));
  interceptUpgrades(
    server,
    (req) => req.url?.startsWith('/homeapp/ws'),
    (req, socket, head) => {
      if (req.url.includes('token=chunked')) {
        // a refusal with a chunked body and a cookie
        socket.end('HTTP/1.1 403 Forbidden\r\nSet-Cookie: a=b\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nnope!\r\n0\r\n\r\n');
        return;
      }
      if (!req.url.includes('token=ok')) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    },
  );
  const port = await listen(server);
  return { server, port, wss };
}

/**
 * A forwarding web instance: web's public paths in front of its login, web's body parsers and login, and the
 * forwarding mounted at /homeapp.
 *
 * @param {() => Promise<import('../src/relay/target.js').RelayTarget>} resolve
 * @param {object} [options]
 * @param {(req: http.IncomingMessage) => string|null} [options.login] the user name a request signed in with,
 *   null: refused with 401 (default: everybody is "user")
 */
async function startForwarder(resolve, { login = () => 'user' } = {}) {
  const web = express();
  const server = http.createServer(web);
  const forwarder = createRelayForwarder({
    adapter: { log: silentLog },
    mainInstance: 'web.0',
    basePath: '/homeapp/',
    key: KEY,
    userOf: (req) => `system.user.${req.user}`,
    server,
    resolve,
  });
  // the public paths of lib/web.js (publicRoutes)
  for (const publicPath of ['/homeapp/api/webhook', '/homeapp/api/kiosk', '/homeapp/api/health']) {
    web.use(publicPath, (req, res, next) => forwarder.publicHandler(req, res, next));
  }
  web.use(express.json({ verify: (req, _res, buf) => (req.rawBody = buf) }));
  web.use((req, res, next) => {
    req.user = login(req);
    return req.user ? next() : res.status(401).send('login required at the forwarding web instance');
  });
  web.use('/homeapp', forwarder.handler);
  const port = await listen(server);
  return { server, port, forwarder };
}

test('requests are forwarded signed with the user of the forwarding web instance', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }));
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });
  const base = `http://127.0.0.1:${relay.port}`;

  const get = await fetch(`${base}/homeapp/api/echo?x=1`, { headers: { cookie: SESSION } });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('set-cookie'), null, 'cookies of the main web instance stay there');
  assert.deepEqual(await get.json(), { url: '/api/echo?x=1', baseUrl: '/homeapp', user: 'system.user.user', relayHeader: null });

  const post = await fetch(`${base}/homeapp/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'a.b', value: true }),
  });
  assert.deepEqual(await post.json(), { body: { id: 'a.b', value: true }, user: 'system.user.user' });

  // web's parser already decompressed the body: the main web instance must not do it again
  const gzipped = await fetch(`${base}/homeapp/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body: gzipSync(JSON.stringify({ packed: true })),
  });
  assert.equal(gzipped.status, 200);
  assert.deepEqual(await gzipped.json(), { body: { packed: true }, user: 'system.user.user' });

  const stream = await fetch(`${base}/homeapp/stream`);
  assert.equal(await stream.text(), 'part1;part2');

  // user ids may contain letters that a header can not carry as they are
  const cyrillic = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }), {
    login: () => 'иван',
  });
  t.after(() => {
    cyrillic.forwarder.stop();
    cyrillic.server.close();
  });
  const ivan = await fetch(`http://127.0.0.1:${cyrillic.port}/homeapp/api/echo`);
  assert.equal(ivan.status, 200);
  assert.equal((await ivan.json()).user, 'system.user.иван');
});

test('only the public endpoints skip the login of the forwarding web instance, with a bearer token only', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }), {
    login: (req) => (req.headers.cookie === SESSION ? 'user' : null),
  });
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });
  const base = `http://127.0.0.1:${relay.port}`;

  // a kiosk agent: no login here, its token as bearer; the session cookie of this web instance stays here
  const report = await fetch(`${base}/homeapp/api/kiosk/report?token=t`, {
    method: 'POST',
    headers: { authorization: 'Bearer kiosk-token', cookie: SESSION, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.deepEqual(await report.json(), { public: true, authorization: 'Bearer kiosk-token', cookie: null });
  const basic = await fetch(`${base}/homeapp/api/health`, { headers: { authorization: 'Basic dXNlcjpwYXNz' } });
  assert.deepEqual(await basic.json(), { public: true, authorization: null, cookie: null });

  // everything else below the public paths needs the login here and is then forwarded signed
  const anonymous = await fetch(`${base}/homeapp/api/kiosk`);
  assert.equal(anonymous.status, 401);
  assert.equal(await anonymous.text(), 'login required at the forwarding web instance');
  const list = await fetch(`${base}/homeapp/api/kiosk`, { headers: { cookie: SESSION } });
  assert.deepEqual(await list.json(), { displays: [], user: 'system.user.user' });
  for (const [method, path] of [
    ['GET', '/homeapp/api/kiosk/report'],
    ['POST', '/homeapp/api/health'],
    ['GET', '/homeapp/api/kiosk/events/more'],
    ['GET', '/homeapp/api/webhook/motion/a/b'],
    ['GET', '/homeapp/api/webhook/other/a'],
  ]) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(await res.text(), 'login required at the forwarding web instance', `${method} ${path}`);
  }
});

test('requests without Host header neither crash the forwarding web instance nor fail', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }));
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });

  // in front of web's login: an unhandled error here would end the whole web adapter
  const upgrade = await rawRequest(relay.port, 'GET /homeapp/ws?token=x HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  assert.match(upgrade, /^HTTP\/1\.1 401/);
  const old = await rawRequest(relay.port, 'GET /homeapp/api/echo HTTP/1.0\r\n\r\n');
  assert.match(old, /^HTTP\/1\.1 200/);
  assert.match(old, /"user":"system\.user\.user"/);
});

test('the main web instance refuses forwarded requests without a valid signature', async (t) => {
  const main = await startMain();
  t.after(() => main.server.close());
  const url = `http://127.0.0.1:${main.port}/homeapp/_relay/api/echo`;
  const admin = encodeRelayUser('system.user.admin');
  const user = encodeRelayUser('system.user.user');

  const unsigned = await fetch(url, { headers: { [RELAY_USER_HEADER]: admin } });
  assert.equal(unsigned.status, 403);

  // a signature taken from another request does not make the caller an administrator
  const signature = signRelay(KEY, { method: 'GET', path: '/homeapp/_relay/api/echo', user });
  const forged = await fetch(url, { headers: { [RELAY_HEADER]: signature, [RELAY_USER_HEADER]: admin } });
  assert.equal(forged.status, 403);

  const valid = await fetch(url, { headers: { [RELAY_HEADER]: signature, [RELAY_USER_HEADER]: user } });
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).user, 'system.user.user');

  // only the relay path itself, not every path that starts like it
  const receiver = createRelayReceiver({ key: KEY, basePath: '/homeapp/', app: () => assert.fail('app called') });
  const lookalike = '/homeapp/_relayed/api/echo';
  const res = { writeHead: (status) => (res.status = status), end() {} };
  receiver(
    {
      method: 'GET',
      url: lookalike,
      headers: { [RELAY_HEADER]: signRelay(KEY, { method: 'GET', path: lookalike, user }), [RELAY_USER_HEADER]: user },
    },
    res,
    () => assert.fail('next called'),
  );
  assert.equal(res.status, 403);
});

test('a client can not bring its own signature through the forwarding web instance', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }));
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });
  const admin = encodeRelayUser('system.user.admin');
  const signature = signRelay(KEY, { method: 'GET', path: '/homeapp/_relay/api/echo', user: admin });
  const res = await fetch(`http://127.0.0.1:${relay.port}/homeapp/api/echo`, {
    headers: { [RELAY_HEADER]: signature, [RELAY_USER_HEADER]: admin },
  });
  assert.equal((await res.json()).user, 'system.user.user');
});

test('the live push WebSocket is piped through to the main web instance', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }));
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });

  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/homeapp/ws?token=ok`);
  await once(ws, 'open');
  ws.send('ping');
  const [message] = await once(ws, 'message');
  assert.equal(String(message), 'echo:ping');
  ws.close();

  const refused = new WebSocket(`ws://127.0.0.1:${relay.port}/homeapp/ws?token=bad`);
  refused.on('error', () => {});
  const [, response] = await once(refused, 'unexpected-response');
  assert.equal(response.statusCode, 401);
  refused.terminate();

  // the body of a refusal is passed on decoded, so its head must not announce chunks; cookies stay there
  const chunked = await rawRequest(
    relay.port,
    'GET /homeapp/ws?token=chunked HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
  );
  assert.match(chunked, /^HTTP\/1\.1 403 Forbidden\r\n/);
  assert.doesNotMatch(chunked, /transfer-encoding|set-cookie/i);
  assert.match(chunked, /\r\n\r\nnope!$/);
});

test('an unreachable main web instance answers 502 and is looked up again', async (t) => {
  const closed = http.createServer();
  const deadPort = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
  let lookups = 0;
  const relay = await startForwarder(async () => {
    lookups++;
    return { protocol: 'http:', host: '127.0.0.1', port: deadPort };
  });
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
  });

  const api = await fetch(`http://127.0.0.1:${relay.port}/homeapp/api/status`);
  assert.equal(api.status, 502);
  assert.match((await api.json()).error, /web\.0/);
  const page = await fetch(`http://127.0.0.1:${relay.port}/homeapp/`);
  assert.equal(page.status, 502);
  assert.match(await page.text(), /web\.0/);
  assert.equal(lookups, 2, 'the address is not kept after a failure');
});

// --- lib/web.js -----------------------------------------------------------------------------------------

/**
 * The web extension of lib/web.js with a fake web around it.
 *
 * @param {Record<string, unknown>} native settings of the HomeApp instance
 * @param {string} webNamespace the web instance that loads it
 */
function loadExtension(native, webNamespace) {
  const HomeAppWebExtension = require('../../lib/web.js');
  const started = [];
  class Probe extends HomeAppWebExtension {
    start() {
      started.push('app');
      return Promise.resolve();
    }
  }
  const adapter = {
    namespace: webNamespace,
    host: 'pi',
    log: silentLog,
    getForeignObjectAsync: async (id) => (id === 'system.config' ? { native: { secret: 'secret' } } : null),
    setForeignStateAsync: async () => {},
  };
  const router = express.Router();
  const server = http.createServer();
  const ext = new Probe(server, { defaultUser: 'user' }, adapter, { _id: 'system.adapter.homeapp.0', native }, router);
  return { ext, started, server };
}

test('lib/web.js: one web instance runs HomeApp itself', async () => {
  const { ext, started } = loadExtension({ webInstance: 'web.0' }, 'web.0');
  await ext.ready;
  assert.equal(ext.isMain, true);
  assert.deepEqual(started, ['app']);
  assert.deepEqual(
    ext.publicRoutes().map((r) => r.path),
    ['/homeapp/api/webhook', '/homeapp/api/kiosk', '/homeapp/api/health'],
  );
});

test('lib/web.js: with all web instances only the main one runs HomeApp, the others forward', async () => {
  const main = loadExtension({ webInstance: '*', mainWebInstance: 'web.1' }, 'web.1');
  await main.ext.ready;
  assert.equal(main.ext.isMain, true);
  assert.deepEqual(main.started, ['app']);
  assert.ok(main.ext.publicRoutes().some((r) => r.path === '/homeapp/_relay'));

  const other = loadExtension({ webInstance: '*', mainWebInstance: 'system.adapter.web.1' }, 'web.0');
  await other.ext.ready;
  assert.equal(other.ext.isMain, false);
  assert.equal(other.ext.mainWebInstance, 'web.1');
  assert.deepEqual(other.started, []);
  assert.ok(other.ext.relay, 'forwarding runs');
  assert.ok(!other.ext.publicRoutes().some((r) => r.path === '/homeapp/_relay'));
  await other.ext.unload();
  assert.equal(other.ext.relay, null);

  const byDefault = loadExtension({ webInstance: '*' }, 'web.0');
  await byDefault.ext.ready;
  assert.equal(byDefault.ext.isMain, true, 'web.0 is the main web instance unless another one is chosen');
});
