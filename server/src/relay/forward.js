/**
 * Passing a request or a WebSocket upgrade on to the main web instance of HomeApp and its answer back
 * (see relay/index.js). Bodies, answers and streams (e.g. MJPEG camera streams) are piped through as they
 * are; a client that leaves ends the request to the main web instance as well.
 */
import http from 'node:http';
import https from 'node:https';
import { RELAY_HEADER, RELAY_USER_HEADER } from './signature.js';

/** Headers that only apply to one connection and are never passed on. */
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/**
 * @typedef {import('./target.js').RelayTarget} RelayTarget
 * @typedef {import('node:http').IncomingMessage & {body?: unknown, rawBody?: Buffer, _body?: boolean,
 *   originalUrl?: string}} ForwardedRequest
 */

/**
 * The headers of `headers` without the hop-by-hop ones (also those that `Connection` names).
 *
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @returns {Record<string, string|string[]|undefined>}
 */
function endToEnd(headers) {
  const result = { ...headers };
  const named = String(headers.connection ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase());
  for (const name of [...HOP_BY_HOP, ...named]) {
    delete result[name];
  }
  return result;
}

/**
 * The headers of a forwarded request: the client's own, the X-Forwarded-* headers and `extra`. Relay
 * headers a client sent itself are dropped, and so are its cookies: they belong to the login of this web
 * instance and are of no use to the main one. Its Authorization header is dropped too, except a bearer token
 * with `keepBearer` (a kiosk agent sends its token as `Authorization: Bearer …`).
 *
 * @param {ForwardedRequest} req
 * @param {Record<string, string>} extra
 * @param {boolean} keepBearer whether to pass on an `Authorization: Bearer …` header (the public endpoints)
 * @returns {Record<string, string|string[]|undefined>}
 */
function requestHeaders(req, extra, keepBearer) {
  const headers = endToEnd(req.headers);
  delete headers.cookie;
  if (!keepBearer || !/^Bearer\s/i.test(String(headers.authorization ?? ''))) {
    delete headers.authorization;
  }
  delete headers[RELAY_HEADER];
  delete headers[RELAY_USER_HEADER];
  const forwardedFor = [req.headers['x-forwarded-for'], req.socket?.remoteAddress].filter(Boolean).join(', ');
  if (forwardedFor) {
    headers['x-forwarded-for'] = forwardedFor;
  }
  headers['x-forwarded-proto'] ??= /** @type {import('node:tls').TLSSocket} */ (req.socket)?.encrypted ? 'https' : 'http';
  // a request may come without Host (HTTP/1.0, or a WebSocket upgrade); an undefined header value would throw
  if (headers['x-forwarded-host'] === undefined && req.headers.host) {
    headers['x-forwarded-host'] = req.headers.host;
  }
  return { ...headers, ...extra };
}

/**
 * The body of a request that a parser of web already read (web keeps the bytes as `rawBody`; else the
 * parsed body is serialized again), or null while the body is still in the stream.
 *
 * @param {ForwardedRequest} req
 * @returns {Buffer|null}
 */
export function readBody(req) {
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
  if (!hasBody) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(req.rawBody)) {
    return req.rawBody;
  }
  if (!req._body && !req.readableEnded) {
    return null;
  }
  const { body } = req;
  if (body === undefined || body === null) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (typeof body === 'string') {
    return Buffer.from(body);
  }
  if (/application\/x-www-form-urlencoded/i.test(String(req.headers['content-type'] ?? ''))) {
    return Buffer.from(new URLSearchParams(/** @type {Record<string, string>} */ (body)).toString());
  }
  return Buffer.from(JSON.stringify(body));
}

/**
 * The options of a request to the main web instance.
 *
 * @param {RelayTarget} target
 * @param {string} method
 * @param {string} path
 * @param {Record<string, string|string[]|undefined>} headers
 * @returns {https.RequestOptions}
 */
const requestOptions = (target, method, path, headers) => ({
  protocol: target.protocol,
  host: target.host,
  port: target.port,
  method,
  path,
  headers,
  // web often runs with a self-signed certificate; the requests are authenticated by their signature
  rejectUnauthorized: false,
});

/**
 * Starts a request to the main web instance.
 *
 * @param {RelayTarget} target
 * @param {string} method
 * @param {string} path
 * @param {Record<string, string|string[]|undefined>} headers
 * @returns {import('node:http').ClientRequest|Error} the error if Node refuses the request (e.g. a header
 *   value it does not allow); it throws that synchronously, outside of every 'error' listener
 */
function startRequest(target, method, path, headers) {
  const client = target.protocol === 'https:' ? https : http;
  try {
    return client.request(requestOptions(target, method, path, headers));
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * Answer to a WebSocket upgrade that can not be forwarded.
 *
 * @param {string} status status code and text, e.g. `502 Bad Gateway`
 * @returns {string}
 */
const rawStatus = (status) => `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;

/**
 * Forwards `req` to `path` of the main web instance and pipes its answer to `res`. Cookies of the main web
 * instance are not passed back: they would replace the session cookie of this web instance in the browser.
 *
 * @param {ForwardedRequest} req
 * @param {import('node:http').ServerResponse} res
 * @param {RelayTarget} target
 * @param {object} options
 * @param {string} options.path path with query at the main web instance
 * @param {Record<string, string>} [options.headers] additional headers (the signature)
 * @param {boolean} [options.keepBearer] pass on an `Authorization: Bearer …` header (see requestHeaders)
 * @param {(err: Error) => void} options.onError called if the main web instance can not be reached (before
 *   anything was answered)
 */
export function forwardRequest(req, res, target, { path, headers = {}, keepBearer = false, onError }) {
  const body = readBody(req);
  const outgoing = requestHeaders(req, headers, keepBearer);
  if (body) {
    outgoing['content-length'] = String(body.length);
    // a parser of web already decompressed it
    delete outgoing['content-encoding'];
  } else if (req.headers['transfer-encoding'] !== undefined) {
    outgoing['transfer-encoding'] = 'chunked';
  }
  const upstream = startRequest(target, req.method ?? 'GET', path, outgoing);
  if (upstream instanceof Error) {
    // a request Node can not pass on: the client's fault, not the main web instance's
    if (!res.headersSent) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    }
    res.end('Bad request');
    return;
  }
  upstream.on('response', (response) => {
    const answer = endToEnd(response.headers);
    delete answer['set-cookie'];
    res.writeHead(response.statusCode ?? 502, answer);
    response.pipe(res);
    response.on('error', () => res.destroy());
  });
  upstream.on('error', (err) => {
    if (res.destroyed || res.writableEnded) {
      return;
    }
    if (res.headersSent) {
      res.destroy(err);
    } else {
      onError(err);
    }
  });
  // the browser left (e.g. closed a camera stream): stop the request to the main web instance as well
  res.on('close', () => upstream.destroy());
  if (body) {
    upstream.end(body);
  } else {
    req.pipe(upstream);
  }
}

/**
 * The status line and headers of an HTTP answer, written to a raw socket. Cookies of the main web instance
 * are left out (see forwardRequest). An answer that is not the switch to WebSocket loses its hop-by-hop
 * headers (its body is piped decoded) and ends with the connection.
 *
 * @param {import('node:http').IncomingMessage} response
 * @param {boolean} upgraded whether the main web instance switched protocols (101)
 * @returns {string}
 */
function rawHead(response, upgraded) {
  const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage ?? ''}`];
  for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
    const name = response.rawHeaders[i].toLowerCase();
    if (name === 'set-cookie' || (!upgraded && HOP_BY_HOP.includes(name))) {
      continue;
    }
    lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
  }
  if (!upgraded) {
    lines.push('Connection: close');
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/**
 * Forwards a WebSocket upgrade request to the main web instance and, once it switched protocols, pipes the
 * two connections into each other. A refusal (e.g. 401 for a missing ticket) is passed back as it is.
 *
 * @param {ForwardedRequest} req the upgrade request of the browser
 * @param {import('node:stream').Duplex} socket the connection of the browser
 * @param {Buffer} head the first bytes after the upgrade request
 * @param {RelayTarget} target
 * @param {object} options
 * @param {string} options.path path with query at the main web instance
 * @param {(err: Error) => void} [options.onError] called if the main web instance can not be reached
 */
export function forwardUpgrade(req, socket, head, target, { path, onError }) {
  // the live push authenticates with its ticket in the URL
  const outgoing = requestHeaders(req, {}, false);
  outgoing.connection = 'Upgrade';
  outgoing.upgrade = req.headers.upgrade ?? 'websocket';
  const upstream = startRequest(target, req.method ?? 'GET', path, outgoing);
  if (upstream instanceof Error) {
    socket.end(rawStatus('400 Bad Request'));
    return;
  }
  socket.on('error', () => upstream.destroy());

  upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
    const close = () => {
      upstreamSocket.destroy();
      socket.destroy();
    };
    // the browser left while the main web instance answered
    if (socket.destroyed) {
      close();
      return;
    }
    upstreamSocket.on('error', close);
    upstreamSocket.on('close', close);
    socket.on('close', close);
    socket.write(rawHead(response, true));
    if (upstreamHead?.length) {
      socket.write(upstreamHead);
    }
    if (head?.length) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });
  upstream.on('response', (response) => {
    socket.write(rawHead(response, false));
    response.pipe(socket);
  });
  upstream.on('error', (err) => {
    onError?.(err);
    if (!socket.destroyed) {
      socket.end(rawStatus('502 Bad Gateway'));
    }
  });
  upstream.end();
}
