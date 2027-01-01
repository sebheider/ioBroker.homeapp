import { PassThrough } from 'node:stream';
import WebSocket from 'ws';
import { LocalizedError } from '../i18n/index.js';
import * as timers from '../util/timers.js';

/**
 * Relays the station's WebSocket messages as length-prefixed binary records. The DSM session remains
 * on the server; neither its id nor the upstream address is exposed to the browser.
 *
 * @param {import('./session.js').DsmSession} session
 * @param {string} id
 * @returns {Promise<PassThrough>}
 */
export async function openVideoStream(session, id) {
  if (!session.sid) {
    await session.login();
  }
  session.assertOpen();
  const url = new URL('/ss_webstream_task/', session.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('camId', id);
  url.searchParams.set('_sid', session.sid);

  return new Promise((resolve, reject) => {
    const stream = new PassThrough();
    const socket = new WebSocket(url, {
      rejectUnauthorized: Boolean(session.cfg.verifySsl),
      handshakeTimeout: 10000,
      maxPayload: 8 * 1024 * 1024,
    });
    let opened = false;
    let keepalive = null;
    const cleanup = () => {
      timers.clearInterval(keepalive);
      if (socket.readyState !== WebSocket.CLOSED) {
        socket.terminate();
      }
    };
    stream.on('close', cleanup);
    socket.on('open', () => {
      if (session.closed) {
        stream.destroy();
        reject(new LocalizedError('synology.videoUnavailable'));
        return;
      }
      opened = true;
      keepalive = timers.setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send('keepAlive');
        }
      }, 10000);
      timers.unref(keepalive);
      resolve(stream);
    });
    socket.on('message', (data, binary) => {
      if (!binary || !Buffer.isBuffer(data)) {
        return;
      }
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(data.length);
      if (!stream.write(Buffer.concat([length, data]))) {
        socket.pause();
        stream.once('drain', () => socket.readyState === WebSocket.OPEN && socket.resume());
      }
    });
    socket.on('error', () => {
      if (!opened) {
        reject(new LocalizedError('synology.videoUnavailable'));
      }
      stream.destroy();
    });
    socket.on('close', () => {
      if (!opened) {
        reject(new LocalizedError('synology.videoUnavailable'));
      }
      stream.destroy();
    });
  });
}
