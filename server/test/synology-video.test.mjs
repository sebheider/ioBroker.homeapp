import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import express from 'express';
import { registerCameraRoutes } from '../src/routes/cameras.js';
import { openVideoStream } from '../src/synology/video.js';
import { SurveillanceClient } from '../src/synology/client.js';

test('native video relays complete WebSocket messages and closes the upstream with the reader', async (t) => {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    wss.close();
    server.close();
  });
  const connected = once(wss, 'connection');
  const session = {
    sid: 'test-session',
    cfg: {},
    origin: `http://127.0.0.1:${server.address().port}`,
    assertOpen() {},
  };
  const stream = await openVideoStream(session, '24');
  const [socket, request] = await connected;
  const url = new URL(request.url, session.origin);
  assert.equal(url.pathname, '/ss_webstream_task/');
  assert.equal(url.searchParams.get('camId'), '24');
  assert.equal(url.searchParams.get('_sid'), 'test-session');
  const received = once(stream, 'data');
  socket.send(Buffer.from('test-frame'));
  const [data] = await received;
  assert.equal(data.readUInt32BE(), 10);
  assert.equal(data.subarray(4).toString(), 'test-frame');
  const closed = once(socket, 'close');
  stream.destroy();
  await closed;
});

test('native video reports a failed handshake without exposing its address', async (t) => {
  const server = http.createServer((_req, res) => res.writeHead(403).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const session = {
    sid: 'private-test-session',
    cfg: {},
    origin: `http://127.0.0.1:${server.address().port}`,
    assertOpen() {},
  };
  await assert.rejects(openVideoStream(session, '24'), (err) => {
    assert.doesNotMatch(err.message, /private-test-session/);
    return true;
  });
});

test('stopping the surveillance client closes native video streams and releases their slots', async (t) => {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    wss.close();
    server.close();
  });
  const client = new SurveillanceClient();
  client.session = {
    sid: 'test',
    cfg: {},
    origin: `http://127.0.0.1:${server.address().port}`,
    assertOpen() {},
    close() {},
  };
  const connected = once(wss, 'connection');
  const stream = await client.openVideo('24');
  const [socket] = await connected;
  assert.equal(client.activeStreams, 1);
  const closed = once(socket, 'close');
  const streamClosed = once(stream, 'close');
  client.stop();
  await Promise.all([closed, streamClosed]);
  assert.equal(client.activeStreams, 0);
});

test('camera video route relays data and closes the upstream when the viewer leaves', async (t) => {
  const station = http.createServer();
  const wss = new WebSocketServer({ server: station });
  station.listen(0, '127.0.0.1');
  await once(station, 'listening');
  const client = new SurveillanceClient();
  client.session = {
    sid: 'test',
    cfg: {},
    origin: `http://127.0.0.1:${station.address().port}`,
    assertOpen() {},
    close() {},
  };
  const app = express();
  registerCameraRoutes(app, { store: { isDemo: false }, surveillance: client, cameraList: () => [] });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    client.stop();
    server.closeAllConnections();
    server.close();
    wss.close();
    station.close();
  });
  const connected = once(wss, 'connection');
  const request = fetch(`http://127.0.0.1:${server.address().port}/api/cameras/24/video`);
  const [socket] = await connected;
  socket.send(Buffer.from('video'));
  const response = await request;
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const { value } = await reader.read();
  assert.equal(Buffer.from(value).subarray(4).toString(), 'video');
  const closed = once(socket, 'close');
  await reader.cancel();
  await closed;
});
