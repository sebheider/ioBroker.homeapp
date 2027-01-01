// Motion hub: cooldown per camera and kind, pop-up decision, rising edges of ioBroker datapoints;
// Surveillance Station: event classification, login, camera list, snapshots and the RTSP live streams
// (converted by a fake ffmpeg) or the station's own MJPEG stream against a fake DSM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { MotionHub, normalizeKind } from '../src/motion.js';
import { kindPopupAllowed } from '../src/popup-rules.js';
import { SurveillanceClient } from '../src/synology.js';
import { fetchRtspUrl, mjpegAddress, rtspAddress } from '../src/synology/camera-api.js';
import { liveProducer } from '../src/synology/client.js';
import { MotionEventTracker } from '../src/synology/motion-events.js';
import { DsmSession } from '../src/synology/session.js';

const config = (app = {}, cameras = []) => ({
  app: { motionPopup: true, peoplePopup: true, popupRules: [], ...app },
  surveillance: { motionCooldownSeconds: 60 },
  cameras,
});

const hub = (cfg) => {
  const h = new MotionHub(
    () => cfg,
    (id) => (String(id) === '1' ? 'Eingang' : undefined),
  );
  const events = [];
  h.on('motion', (e) => events.push(e));
  return { h, events };
};

test('normalizeKind maps free text to motion / people', () => {
  assert.equal(normalizeKind('Person'), 'people');
  assert.equal(normalizeKind('erweitert'), 'people');
  assert.equal(normalizeKind(undefined), 'motion');
  assert.equal(normalizeKind('bewegung'), 'motion');
});

test('cooldown is kept per camera and kind', () => {
  const { h, events } = hub(config());
  assert.equal(h.trigger({ cameraId: 1, source: 'Test' }), true);
  assert.equal(h.trigger({ cameraId: 1, source: 'Test' }), false, 'same camera and kind within cooldown');
  assert.equal(h.trigger({ cameraId: 1, source: 'Test', kind: 'people' }), true, 'people is not blocked by motion');
  assert.equal(h.trigger({ cameraId: 2, source: 'Test' }), true);
  assert.equal(events.length, 3);
  assert.equal(events[0].name, 'Eingang');
  assert.equal(events[2].name, 'Kamera 2');
  assert.deepEqual(
    h.recent.map((e) => e.cameraId),
    ['2', '1', '1'],
    'newest first',
  );
});

test('recent motion history covers the six-hour activity timeline', () => {
  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const { h } = hub(config());
    for (let i = 0; i < 31; i++) {
      h.trigger({ cameraId: String(i), source: 'Test' });
    }
    assert.equal(h.recent.length, 31, 'keep more than the previous 30-event limit');

    now += 6 * 60 * 60 * 1000 + 1;
    h.trigger({ cameraId: 'new', source: 'Test' });
    assert.deepEqual(
      h.recent.map((e) => e.cameraId),
      ['new'],
      'discard events outside the timeline',
    );
  } finally {
    Date.now = originalNow;
  }
});

test('pop-up flag combines global, schedule and per-camera switches; hidden cameras are ignored', () => {
  const { h, events } = hub(
    config({ peoplePopup: false }, [
      { id: '1', popupMotion: false },
      { id: '2', hidden: true },
      { id: '3', popup: false },
    ]),
  );
  h.trigger({ cameraId: '1', source: 'T', kind: 'motion' });
  h.trigger({ cameraId: '4', source: 'T', kind: 'people' });
  h.trigger({ cameraId: '4', source: 'T', kind: 'motion' });
  h.trigger({ cameraId: '3', source: 'T', kind: 'motion' });
  assert.equal(h.trigger({ cameraId: '2', source: 'T' }), false);
  assert.deepEqual(
    events.map((e) => [e.cameraId, e.kind, e.popup]),
    [
      ['1', 'motion', false],
      ['4', 'people', false],
      ['4', 'motion', true],
      ['3', 'motion', false],
    ],
  );
});

test('kindPopupAllowed respects the global switch of the kind', () => {
  assert.equal(kindPopupAllowed({ motionPopup: false }, 'motion', '1'), false);
  assert.equal(kindPopupAllowed({ motionPopup: false }, 'people', '1'), true);
  assert.equal(kindPopupAllowed(undefined, 'people', '1'), true);
});

test('ioBroker datapoints fire only on a rising edge', () => {
  const { h, events } = hub(config({}, [{ id: '5', motionState: 'm.5', peopleState: 'p.5' }]));
  h.onState('m.5', { val: true }); // first value after connecting: no event
  h.onState('m.5', { val: false });
  h.onState('m.5', { val: 1 });
  h.onState('m.5', { val: true }); // still on: no new event
  h.onState('p.5', { val: 'false' });
  h.onState('p.5', { val: 'true' });
  assert.deepEqual(
    events.map((e) => [e.cameraId, e.kind, e.source]),
    [
      ['5', 'motion', 'ioBroker'],
      ['5', 'people', 'ioBroker'],
    ],
  );
});

test('Surveillance Station events: the first poll only records, new ones are classified by reason', () => {
  const tracker = new MotionEventTracker();
  const cfg = { eventReasons: '2, 3', peopleReasons: '7' };
  assert.deepEqual(tracker.update([{ id: 1, reason: 2, cameraId: 5 }], cfg), []);
  const list = [
    { id: 1, reason: 2, cameraId: 5 }, // already known
    { id: 2, reason: 7, camera_id: 6 },
    { id: 3, reason: 0, cameraId: 5 }, // continuous recording
    { id: 4, reason: 3, camId: 7 },
  ];
  assert.deepEqual(tracker.update(list, cfg, 1000), [
    { cameraId: '6', kind: 'people', reason: '7' },
    { cameraId: '7', kind: 'motion', reason: '3' },
  ]);
  assert.deepEqual(tracker.reasonStats, { 0: { count: 1, last: 1000 }, 3: { count: 1, last: 1000 }, 7: { count: 1, last: 1000 } });
  assert.deepEqual(tracker.update(list, cfg), [], 'nothing new');
});

/**
 * Fake DSM: API discovery, login (answered by `login`), the camera list and snapshots (the body names the
 * stream profile).
 *
 * @param {import('node:test').TestContext} t the test (closes the server when it ends)
 * @param {(params: Record<string, string>) => object} login answers a login request (its parameters)
 * @param {{snapshot?: (params: Record<string, string>) => string, liveView?: (params: Record<string, string>) => object}} [answers]
 *   `snapshot`: body of a snapshot (default: names the stream profile), `liveView`: answer of GetLiveViewPath
 * @returns {Promise<{logins: Array<Record<string, string>>, snapshots: string[], cfg: object}>} the received
 *   logins, the stream profiles of the received snapshot requests and the Surveillance Station settings for
 *   the fake
 */
async function fakeDsm(
  t,
  login,
  { snapshot = (params) => `profile ${params.profileType}`, liveView = () => ({ success: false, error: { code: 105 } }) } = {},
) {
  const logins = [];
  const snapshots = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://dsm');
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const params = Object.fromEntries(new URLSearchParams(body || url.search));
    const api = (path, maxVersion) => ({ path, maxVersion, minVersion: 1 });
    let answer = { success: false, error: { code: 103 } };
    if (url.pathname === '/webapi/query.cgi') {
      answer = { success: true, data: { 'SYNO.API.Auth': api('auth.cgi', 7), 'SYNO.SurveillanceStation.Camera': api('entry.cgi', 9) } };
    } else if (url.pathname === '/webapi/auth.cgi') {
      logins.push(params);
      answer = login(params);
    } else if (params.method === 'List' && params._sid === 'S1') {
      answer = { success: true, data: { cameras: [{ id: 3, newName: 'Hof' }, { id: 4 }] } };
    } else if (params.method === 'GetSnapshot' && params._sid === 'S1') {
      snapshots.push(params.profileType);
      res.setHeader('Content-Type', 'image/jpeg');
      return res.end(snapshot(params));
    } else if (params.method === 'GetLiveViewPath' && params._sid === 'S1') {
      answer = liveView(params);
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { logins, snapshots, cfg: { enabled: true, host: '127.0.0.1', port: server.address().port, account: 'cam', password: 'pw' } };
}

test('SurveillanceClient: a rejected login is a localized status error and stops the retries', async (t) => {
  const dsm = await fakeDsm(t, () => ({ success: false, error: { code: 400 } }));
  const client = new SurveillanceClient();
  t.after(() => client.stop());
  client.configure(dsm.cfg);
  await once(client, 'status');
  const { connected, error } = client.status();
  assert.equal(connected, false);
  assert.equal(error.format('en'), 'Wrong user name or password');
  assert.equal(error.format('de'), 'Benutzername oder Passwort falsch');
  await client.refreshCameras();
  assert.equal(dsm.logins.length, 1, 'credential problems are not retried');
  await assert.rejects(new SurveillanceClient().snapshot('1'), { message: 'The Surveillance Station is not set up' });
});

test('SurveillanceClient: camera list and a 2-factor code that is used only once', async (t) => {
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1', did: 'D1' } }));
  const client = new SurveillanceClient();
  t.after(() => client.stop());
  const deviceIds = [];
  client.on('deviceId', (id) => deviceIds.push(id));
  client.configure({ ...dsm.cfg }, '123 456');
  await once(client, 'status');
  assert.deepEqual(client.status().error, null);
  assert.deepEqual(client.cameras, [
    { id: '3', name: 'Hof', enabled: true },
    { id: '4', name: 'Kamera 4', enabled: true },
  ]);
  assert.deepEqual(deviceIds, ['D1']);
  client.session.dropLogin();
  await client.refreshCameras();
  assert.deepEqual(
    dsm.logins.map((p) => [p.otp_code, p.device_id]),
    [
      ['123456', undefined],
      [undefined, 'D1'],
    ],
    'the renewal sends the device token instead of the code',
  );
});

test('SurveillanceClient: snapshots are shared per camera and quality', async (t) => {
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }));
  const client = new SurveillanceClient();
  t.after(() => client.stop());
  client.configure(dsm.cfg);
  await once(client, 'status');
  const picture = async (quality) => String((await client.snapshot('3', quality)).body);
  assert.equal(await picture('low'), 'profile 2');
  assert.equal(await picture('high'), 'profile 0', 'the live view does not get the picture of the tiles');
  assert.equal(await picture('low'), 'profile 2');
  assert.equal(await picture('unknown'), 'profile 1');
  assert.equal(await picture('balanced'), 'profile 1');
  assert.deepEqual(dsm.snapshots, ['2', '0', '1'], 'requests within a second share one picture; unknown qualities are "balanced"');
});

/* ------------------------------------------------------------------ live streams: RTSP converted by ffmpeg */

/** Stream key of the fake station; it must never show up in errors or logs. */
const STREAM_KEY = 'a1b2c3secretkey';
/**
 * GetLiveViewPath answer of the fake station (addresses as a DS 9.x reports them).
 *
 * @param {Record<string, string>} params parameters of the request
 */
const LIVE_VIEW = (params) => ({
  success: true,
  data: [
    {
      id: Number(params.idList),
      mjpegHttpPath: `http://nas:5000/webapi/entry.cgi?api=SYNO.SurveillanceStation.Stream.VideoStreaming&StmKey="${STREAM_KEY}"`,
      rtspPath: `rtsp://syno:${STREAM_KEY}@192.168.10.10:554/Sms=${params.idList}.unicast`,
    },
  ],
});
/** A tiny picture of the fake ffmpeg. */
const FRAME = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

/**
 * Fake ffmpeg: records the arguments of every start and the kills; `frame()` writes a picture of the
 * last started process in ffmpeg's multipart format.
 */
function fakeFfmpeg() {
  const runs = [];
  const spawn = (cmd, args) => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      setImmediate(() => proc.emit('close', null));
    };
    runs.push({ cmd, args, proc });
    return proc;
  };
  const frame = (run = runs.at(-1)) =>
    run.proc.stdout.write(
      Buffer.concat([
        Buffer.from(`--homeappffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ${FRAME.length}\r\n\r\n`),
        FRAME,
        Buffer.from('\r\n'),
      ]),
    );
  return { runs, spawn, frame };
}

/**
 * Waits until `check` returns true (polls every 5 ms, at most 2 s).
 *
 * @param {() => boolean} check
 */
async function until(check) {
  for (let i = 0; i < 400 && !check(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(check(), 'condition not reached in time');
}

test('rtspAddress: keeps the reported address, fixes a localhost and rejects anything but RTSP', () => {
  const raw = `rtsp://syno:${STREAM_KEY}@192.168.10.10:554/Sms=24.unicast`;
  assert.equal(rtspAddress(raw, 'nas'), raw);
  const local = (host) => `rtsp://syno:${STREAM_KEY}@${host}:554/Sms=24.unicast`;
  assert.equal(rtspAddress(local('127.0.0.1'), 'nas.local'), local('nas.local'));
  for (const bad of [undefined, '', 'http://nas:5000/webapi/entry.cgi', '-i /etc/passwd']) {
    assert.throws(() => rtspAddress(bad, 'nas'), { message: 'The Surveillance Station reports no RTSP address for this camera' });
  }
});

test('fetchRtspUrl: rtspPath of GetLiveViewPath; a missing live view privilege is named', async (t) => {
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { liveView: LIVE_VIEW });
  const session = new DsmSession(dsm.cfg);
  t.after(() => session.close());
  assert.equal(await fetchRtspUrl(session, '24'), `rtsp://syno:${STREAM_KEY}@192.168.10.10:554/Sms=24.unicast`);

  const denied = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }));
  const other = new DsmSession(denied.cfg);
  t.after(() => other.close());
  await assert.rejects(fetchRtspUrl(other, '24'), /may not open the live view/);
  const empty = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), {
    liveView: () => ({ success: true, data: [{ id: 24 }] }),
  });
  const third = new DsmSession(empty.cfg);
  t.after(() => third.close());
  await assert.rejects(fetchRtspUrl(third, '24'), /no RTSP address/);
});

test('liveProducer: ffmpeg gets the RTSP address as a separate argument, errors hide the stream key', async (t) => {
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { liveView: LIVE_VIEW });
  const session = new DsmSession(dsm.cfg);
  t.after(() => session.close());
  const ffmpeg = fakeFfmpeg();
  const logged = [];
  const frames = [];
  let ended;
  const handle = liveProducer(session, '24', { width: 1280, fps: 10, spawn: ffmpeg.spawn }, (err) => logged.push(err))(
    (f) => frames.push(f),
    (err) => (ended = err),
  );
  await until(() => ffmpeg.runs.length === 1);
  const { cmd, args } = ffmpeg.runs[0];
  assert.equal(cmd, 'ffmpeg');
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(at('-rtsp_transport'), 'tcp');
  assert.equal(at('-i'), `rtsp://syno:${STREAM_KEY}@192.168.10.10:554/Sms=24.unicast`);
  assert.equal(at('-f'), 'mpjpeg');
  assert.equal(at('-vf'), "fps=10,scale='min(1280,iw)':-2");
  assert.ok(args.includes('-an'), 'no audio');
  assert.equal(args.at(-1), 'pipe:1', 'no files');
  ffmpeg.frame();
  await until(() => frames.length === 1);
  assert.deepEqual(frames[0].body, FRAME);

  ffmpeg.runs[0].proc.stderr.write(`rtsp://syno:${STREAM_KEY}@192.168.10.10:554/Sms=24.unicast: Connection refused\n`);
  ffmpeg.runs[0].proc.emit('close', 1);
  assert.match(ended.message, /^Live stream: .*Connection refused/);
  assert.doesNotMatch(ended.message, new RegExp(STREAM_KEY));
  assert.equal(logged.length, 1);
  handle.close();
  assert.ok(ffmpeg.runs[0].proc.killed);

  const missing = await new Promise((resolve) => {
    liveProducer(
      session,
      '24',
      {
        width: 640,
        fps: 5,
        spawn: () => {
          const proc = fakeFfmpeg().spawn('ffmpeg', []);
          setImmediate(() => {
            proc.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }));
            proc.emit('close', null);
          });
          return proc;
        },
      },
      () => {},
    )(() => {}, resolve);
  });
  assert.match(missing.message, /ffmpeg is not installed/);
});

test('SurveillanceClient: live streams share one ffmpeg per camera and end it when nobody watches', async (t) => {
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { liveView: LIVE_VIEW });
  const ffmpeg = fakeFfmpeg();
  const client = new SurveillanceClient({ spawn: ffmpeg.spawn });
  t.after(() => client.stop());
  client.configure({ ...dsm.cfg, streamWidth: 99999, streamFps: 'x' });
  await once(client, 'status');
  const opening = [client.openStream('3'), client.openStream('3')];
  await until(() => ffmpeg.runs.length === 1);
  ffmpeg.frame();
  const [a, b] = await Promise.all(opening);
  assert.equal(ffmpeg.runs.length, 1, 'one ffmpeg for both viewers');
  const args = ffmpeg.runs[0].args;
  assert.equal(args[args.indexOf('-vf') + 1], "fps=10,scale='min(3840,iw)':-2", 'width and frame rate are limited');
  assert.match(a.headers['content-type'], /^multipart\/x-mixed-replace; boundary=/);
  const [chunk] = await once(a, 'data');
  assert.ok(chunk.includes(FRAME), 'the stream starts with the newest picture');
  assert.equal(client.activeStreams, 2);
  a.destroy();
  b.destroy();
  await until(() => client.activeStreams === 0);
  client.stop();
  assert.ok(ffmpeg.runs[0].proc.killed, 'no ffmpeg is left behind');
});

test('SurveillanceClient: a snapshot the station keeps repeating is taken from the RTSP stream', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { snapshot: () => 'old picture', liveView: LIVE_VIEW });
  const ffmpeg = fakeFfmpeg();
  const client = new SurveillanceClient({ spawn: ffmpeg.spawn });
  t.after(() => client.stop());
  client.configure(dsm.cfg);
  await once(client, 'status');
  assert.equal(String((await client.snapshot('3', 'high')).body), 'old picture');
  t.mock.timers.tick(2000);
  assert.equal(String((await client.snapshot('3', 'high')).body), 'old picture', 'a repeated picture is fine for a moment');
  assert.equal(ffmpeg.runs.length, 0);
  t.mock.timers.tick(4000);
  const pending = client.snapshot('3', 'high');
  await until(() => ffmpeg.runs.length === 1);
  ffmpeg.frame();
  assert.deepEqual((await pending).body, FRAME, 'the same bytes for 5 s: the picture comes from the RTSP stream');
  t.mock.timers.tick(2000);
  const requests = dsm.snapshots.length;
  const next = client.snapshot('3', 'high');
  ffmpeg.frame();
  assert.deepEqual((await next).body, FRAME);
  assert.equal(dsm.snapshots.length, requests, 'the station is not asked while it repeats its picture');
});

test('SurveillanceClient: native video mode does not start ffmpeg for repeated snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { snapshot: () => 'old picture', liveView: LIVE_VIEW });
  const ffmpeg = fakeFfmpeg();
  const client = new SurveillanceClient({ spawn: ffmpeg.spawn });
  t.after(() => client.stop());
  client.configure({ ...dsm.cfg, streamSource: 'video', videoFallback: 'snapshot' });
  await once(client, 'status');
  await client.snapshot('3');
  t.mock.timers.tick(6000);
  assert.equal(String((await client.snapshot('3')).body), 'old picture');
  assert.equal(ffmpeg.runs.length, 0);
});

test('SurveillanceClient: without an RTSP picture the station snapshot is used without waiting on the stream again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let liveViews = 0;
  const liveView = () => (liveViews++, { success: false, error: { code: 105 } });
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { snapshot: () => 'old picture', liveView });
  const ffmpeg = fakeFfmpeg();
  const client = new SurveillanceClient({ spawn: ffmpeg.spawn });
  t.after(() => client.stop());
  client.configure(dsm.cfg);
  await once(client, 'status');
  await client.snapshot('3', 'high');
  t.mock.timers.tick(6000);
  assert.equal(String((await client.snapshot('3', 'high')).body), 'old picture', 'the failed fallback returns the station picture');
  const tried = liveViews;
  assert.ok(tried > 0);
  t.mock.timers.tick(2000);
  assert.equal(String((await client.snapshot('3', 'high')).body), 'old picture');
  assert.equal(liveViews, tried, 'the stream is not tried again right away');
  assert.equal(ffmpeg.runs.length, 0);
});

test('mjpegAddress: keeps protocol, port and stream key, fixes a localhost and adds the session id', () => {
  const raw = `https://192.168.10.10:50000/webapi/entry.cgi?api=SYNO.SurveillanceStation.Stream.VideoStreaming&StmKey="${STREAM_KEY}"`;
  const url = mjpegAddress(raw, 'nas', 'S1');
  assert.equal(url.origin, 'https://192.168.10.10:50000', 'not the origin of the Web API');
  assert.equal(url.searchParams.get('StmKey'), `"${STREAM_KEY}"`);
  assert.equal(url.searchParams.get('_sid'), 'S1');
  assert.equal(mjpegAddress(`${raw}&_sid=OWN`, 'nas', 'S1').searchParams.get('_sid'), 'OWN', 'a reported session id stays');
  assert.equal(mjpegAddress('http://localhost:50000/x', 'nas.local', null).host, 'nas.local:50000');
  for (const bad of [undefined, '', 'rtsp://nas/x', 'not a url']) {
    assert.throws(() => mjpegAddress(bad, 'nas', 'S1'), { message: 'The Surveillance Station reports no MJPEG address for this camera' });
  }
});

/**
 * Fake MJPEG service of the station on its own port.
 *
 * @param {import('node:test').TestContext} t test context (closes the server afterwards)
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler
 * @returns {Promise<{port: number, requests: URL[]}>}
 */
async function fakeMjpegService(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(new URL(req.url, 'http://x'));
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: server.address().port, requests };
}

test('SurveillanceClient: with streamSource "mjpeg" the station\'s MJPEG address is opened with its own port', async (t) => {
  const service = await fakeMjpegService(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=syno' });
    res.write('--syno\r\nContent-Type: image/jpeg\r\n\r\n');
  });
  const liveView = (params) => ({
    success: true,
    data: [{ id: Number(params.idList), mjpegHttpPath: `http://localhost:${service.port}/webapi/entry.cgi?StmKey="${STREAM_KEY}"` }],
  });
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { liveView });
  const ffmpeg = fakeFfmpeg();
  const client = new SurveillanceClient({ spawn: ffmpeg.spawn });
  t.after(() => client.stop());
  client.configure({ ...dsm.cfg, streamSource: 'mjpeg' });
  await once(client, 'status');
  const stream = await client.openStream('3');
  assert.match(stream.headers['content-type'], /boundary=syno/);
  assert.equal(service.requests[0].searchParams.get('StmKey'), `"${STREAM_KEY}"`);
  assert.equal(service.requests[0].searchParams.get('_sid'), 'S1');
  assert.equal(ffmpeg.runs.length, 0, 'no ffmpeg');
  assert.equal(client.activeStreams, 1);
  client.stop();
  await until(() => client.activeStreams === 0);
});

test('SurveillanceClient: an MJPEG address without a stream is a clear error without the stream key', async (t) => {
  const service = await fakeMjpegService(t, (_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('no'));
  const liveView = () => ({ success: true, data: [{ id: 3, mjpegHttpPath: `http://127.0.0.1:${service.port}/s?StmKey=${STREAM_KEY}` }] });
  const dsm = await fakeDsm(t, () => ({ success: true, data: { sid: 'S1' } }), { liveView });
  const client = new SurveillanceClient();
  t.after(() => client.stop());
  client.configure({ ...dsm.cfg, streamSource: 'mjpeg' });
  await once(client, 'status');
  const err = await client.openStream('3').then(
    () => assert.fail('no stream expected'),
    (e) => e,
  );
  assert.match(err.message, /MJPEG stream of the Surveillance Station does not answer/);
  assert.doesNotMatch(err.message, new RegExp(STREAM_KEY));
  assert.equal(client.activeStreams, 0);
});
