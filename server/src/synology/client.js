/**
 * Client of the Synology Surveillance Station: camera list, snapshots, MJPEG live streams and motion events.
 *
 * Data flow: app/apply-config.js calls {@link SurveillanceClient#configure} with the `surveillance` section
 * of the configuration. The client then refreshes the camera list every minute (`cameras`, used by
 * cameras.js) and polls the event list every few seconds; new motion is emitted as `motion` event and ends
 * up in the MotionHub (motion.js). Every change of the connection state emits `status`; the browsers show
 * {@link SurveillanceClient#status} in the settings. After a 2-factor login DSM issues a device token,
 * emitted as `deviceId` and stored by the configuration. The camera routes (routes/cameras.js) fetch
 * snapshots and open live streams through the client.
 *
 * Live streams: `streamSource: 'video'` relays the station's native video to the browser without conversion.
 * The MJPEG addresses of the station often answer with neither headers nor pictures (e.g. for
 * H.265 cameras), so the RTSP stream of the live view (`rtspPath` of GetLiveViewPath, with a stream key
 * that is requested anew for every start) is converted to MJPEG by ffmpeg (the producer of the printer
 * camera, bambu/camera.js). Every camera has one on-demand {@link FrameCamera}: ffmpeg runs while somebody
 * watches (the MjpegHub shares one stream between all browsers) and stops LIVE_IDLE_MS after the last
 * viewer left, on a configuration change and on shutdown. With `streamSource: 'mjpeg'` the station's own MJPEG
 * stream (`mjpegHttpPath`, opened with its own protocol and port) is passed on instead, without ffmpeg.
 *
 * Snapshots are cached for about a second and shared by all viewers to keep the load on the NAS small.
 * Some stations keep answering GetSnapshot with the same old picture (the time stamp in the picture does
 * not move): a picture that stays byte for byte the same for STALE_AFTER_MS is taken from the RTSP stream
 * instead for a while (a live camera never delivers two identical JPEGs, the sensor noise alone differs).
 * In native video mode snapshots stay with the station, so a repeated picture does not start ffmpeg.
 * The connection itself (transport, API discovery, login) is a {@link DsmSession}; every configuration gets
 * a new one, so requests of an outdated configuration cannot overwrite the state of the current one.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { rtspProducer } from '../bambu/camera.js';
import { FrameCamera } from '../bambu/frame-camera.js';
import { LocalizedError, errorText, tr } from '../i18n/index.js';
import { clampNumber } from '../util/number.js';
import * as timers from '../util/timers.js';
import { fetchCameraList, fetchRtspUrl, fetchSnapshot, openMjpegStream, parseCameraList, snapshotQuality } from './camera-api.js';
import { MotionEventTracker, fetchRecentEvents } from './motion-events.js';
import { DsmSession } from './session.js';
import { openVideoStream } from './video.js';

/** Upper bound of concurrently converted live streams (each one is an ffmpeg process decoding the camera). */
const MAX_STREAMS = 4;
/** Snapshot requests within this window share one upstream request. */
const SNAPSHOT_CACHE_MS = 1200;
/** A snapshot that stays byte for byte the same this long counts as an old picture of the station. */
const STALE_AFTER_MS = 5000;
/** After an old picture the snapshots come from the RTSP stream this long, then the station is asked again. */
const STALE_RECHECK_MS = 10 * 60 * 1000;
/** After the RTSP stream gave no picture either (e.g. camera offline) the station's snapshot is used this long. */
const LIVE_FALLBACK_PAUSE_MS = 2 * 60 * 1000;
/** Picture width and frame rate of the live streams: defaults and allowed ranges. */
const STREAM_WIDTH = { default: 1280, min: 320, max: 3840 };
const STREAM_FPS = { default: 10, min: 1, max: 15 };
/** ffmpeg stops this long after the last viewer left; a picture of the stream is fresh for this long; how long a request waits for the first picture. */
const LIVE_IDLE_MS = 10000;
const LIVE_FRESH_MS = 1500;
const LIVE_WAIT_MS = 20000;
/** Interval of the camera list refresh. */
const CAMERA_REFRESH_MS = 60000;
/** Interval of the event poll in seconds: default and lower bound. */
const POLL_SECONDS = { default: 5, min: 2 };
/** `source` of the motion events of this client. */
const SOURCE = 'Surveillance Station';

/** Errors of the ffmpeg conversion of the live streams (see rtspProducer). */
const STREAM_ERRORS = Object.freeze({
  missing: () => new LocalizedError('synology.ffmpegMissing'),
  rejected: () => new LocalizedError('synology.streamRejected'),
  failed: (message) => new LocalizedError('synology.streamError', { message }),
});

/**
 * Producer of the live pictures of a camera: asks the station for the RTSP address (with a fresh stream key)
 * and converts the stream with ffmpeg. Failures are logged once per message (they contain no stream key).
 *
 * @param {import('./session.js').DsmSession} session connection to the station
 * @param {string} id camera id
 * @param {{width: number, fps: number, spawn?: typeof import('node:child_process').spawn}} output picture
 *   width and frame rate of the MJPEG stream; `spawn` replaces the ffmpeg process in tests
 * @param {(err: Error|null) => void} [log] receives the end of every run (tests)
 */
export function liveProducer(session, id, { width, fps, spawn }, log = logStreamEnd(id)) {
  return (onFrame, onEnd) => {
    let closed = false;
    let inner = null;
    const end = (err) => {
      if (!closed) {
        log(err); // a stopped stream (ffmpeg killed on purpose) is no failure
      }
      onEnd(err);
    };
    fetchRtspUrl(session, id).then((url) => {
      if (!closed) {
        inner = rtspProducer({ url, fps, width, errors: STREAM_ERRORS, spawn })(onFrame, end);
      }
    }, end);
    return {
      close() {
        closed = true;
        inner?.close();
      },
    };
  };
}

/**
 * Logs why the live stream of a camera ended; the same message only once in a row.
 *
 * @param {string} id camera id
 * @returns {(err: Error|null) => void}
 */
function logStreamEnd(id) {
  let last = null;
  return (err) => {
    const message = err?.message ?? null;
    if (message && message !== last) {
      console.warn(`[Surveillance] Live stream of camera ${id}: ${message}`);
    }
    last = message;
  };
}

/** Client for the Synology Surveillance Station Web API (see the file comment). */
export class SurveillanceClient extends EventEmitter {
  /**
   * Creates an idle client; {@link SurveillanceClient#configure} starts it.
   *
   * @param {{spawn?: typeof import('node:child_process').spawn}} [options] `spawn` replaces the ffmpeg
   *   process of the live streams (tests)
   */
  constructor({ spawn } = {}) {
    super();
    this.spawn = spawn;
    /** The `surveillance` section of the configuration (null before the first configure()). */
    this.cfg = null;
    /** @type {DsmSession|null} connection of the current configuration */
    this.session = null;
    /** @type {{id: string, name: string, enabled: boolean}[]} cameras of the last refresh */
    this.cameras = [];
    this.connected = false;
    /** @type {import('../i18n/index.js').I18nText|null} last error, shown in the status */
    this.error = null;
    /** A login failed for a reason that does not fix itself: nothing is retried until the next configure(). */
    this.authFailed = false;
    /** The empty camera list has been logged already (logged once until cameras show up). */
    this.warnedEmpty = false;
    this.events = new MotionEventTracker();
    /** Camera id -> { ts, promise }: short-lived snapshot cache. */
    this.snapshots = new Map();
    /** `id:quality` -> { hash, since }: the last picture of the station and since when it is unchanged. */
    this.snapshotHashes = new Map();
    /** Camera id -> time until which its snapshots come from the RTSP stream (the station repeats an old picture). */
    this.staleSnapshots = new Map();
    /** @type {Map<string, number>} camera id → time until which no RTSP fallback is tried (it failed) */
    this.liveFallbackPaused = new Map();
    /** @type {Map<string, FrameCamera>} camera id -> live pictures converted from RTSP (created on demand) */
    this.liveCameras = new Map();
    this.activeStreams = 0;
    this.videoStreams = new Set();
    this.timers = [];
    /** An event poll is in flight (the poll interval can be shorter than the request timeout). */
    this.polling = false;
  }

  /**
   * Applies a new configuration and (re)starts camera refresh and event polling.
   *
   * @param {object|null} cfg `surveillance` section of the configuration; null or disabled stops the client
   * @param {string|null} [otp] one-time 2-factor code; used for this configuration only and never stored
   */
  configure(cfg, otp = null) {
    this.stop();
    this.cfg = cfg;
    this.cameras = [];
    this.connected = false;
    this.authFailed = false;
    this.error = null;
    this.events = new MotionEventTracker();
    this.snapshots.clear();
    this.snapshotHashes.clear();
    this.staleSnapshots.clear();
    this.liveFallbackPaused.clear();
    if (!this.enabled) {
      return;
    }
    this.session = new DsmSession(cfg, { otp, onDeviceId: (id) => this.emit('deviceId', id) });
    this.refreshCameras();
    const pollSeconds = Math.max(POLL_SECONDS.min, cfg.pollSeconds || POLL_SECONDS.default);
    this.timers.push(timers.setInterval(() => this.refreshCameras(), CAMERA_REFRESH_MS));
    this.timers.push(timers.setInterval(() => this.pollEvents(), pollSeconds * 1000));
  }

  /** Stops all timers, ends the live streams (ffmpeg) and closes the connection of the current configuration. */
  stop() {
    for (const stream of this.videoStreams) {
      stream.destroy();
    }
    this.videoStreams.clear();
    for (const camera of this.liveCameras.values()) {
      camera.close();
    }
    this.liveCameras.clear();
    this.session?.close();
    this.session = null;
    this.polling = false;
    this.timers.forEach(timers.clearInterval);
    this.timers = [];
  }

  /** True if the integration is switched on and a host is configured. */
  get enabled() {
    return Boolean(this.cfg?.enabled && this.cfg.host);
  }

  /**
   * The session of the current configuration.
   *
   * @throws {LocalizedError} when the Surveillance Station is not set up
   */
  requireSession() {
    if (!this.session) {
      throw new LocalizedError('synology.notConfigured');
    }
    return this.session;
  }

  /**
   * Loads the camera list (every minute). An empty list is reported in the log and as a hint in the
   * status, because it usually means that the account lacks camera privileges.
   *
   * @returns {Promise<void>} never rejects; errors end up in the status
   */
  async refreshCameras() {
    const session = this.session;
    if (!session || this.authFailed) {
      return;
    }
    try {
      const data = await fetchCameraList(session);
      if (session !== this.session) {
        return;
      }
      this.cameras = parseCameraList(data);
      this.connected = true;
      this.error = this.cameras.length ? null : tr('synology.noCameras');
      this.logEmptyList(data);
    } catch (err) {
      if (session !== this.session) {
        return;
      }
      this.connected = false;
      this.error = errorText(err);
      session.dropLogin();
      if (err.fatal) {
        this.authFailed = true;
      } // retried only after the configuration was saved again
    }
    this.emit('status');
  }

  /**
   * Logs an empty camera list once, with the fields of the answer (helps to diagnose new DSM versions).
   *
   * @param {object|object[]} data `data` of the Camera.List answer
   */
  logEmptyList(data) {
    if (this.cameras.length) {
      this.warnedEmpty = false;
    } else if (!this.warnedEmpty) {
      this.warnedEmpty = true;
      console.warn('[Surveillance] Camera.List returned no cameras. Fields of the answer:', Object.keys(data), 'total =', data.total);
    }
  }

  /**
   * Polls the event list and emits `motion` for new motion events (see synology/motion-events.js).
   * Only one poll runs at a time.
   *
   * @returns {Promise<void>} never rejects; errors end up in the status
   */
  async pollEvents() {
    const session = this.session;
    if (!session || !this.connected || this.polling) {
      return;
    }
    this.polling = true;
    try {
      const list = await fetchRecentEvents(session);
      if (session !== this.session) {
        return;
      }
      for (const event of this.events.update(list, this.cfg)) {
        this.emit('motion', { ...event, source: SOURCE });
      }
    } catch (err) {
      if (session === this.session) {
        this.error = errorText(err);
      }
    } finally {
      if (session === this.session) {
        this.polling = false;
      }
    }
  }

  /**
   * JPEG snapshot of a camera. Requests arriving within SNAPSHOT_CACHE_MS share one upstream request, so
   * many open browsers do not multiply the load on the NAS.
   *
   * @param {string} id camera id
   * @param {'high'|'balanced'|'low'} [quality] stream profile the snapshot is taken from
   * @returns {Promise<{body: Buffer, type: string}>}
   * @throws {LocalizedError} when the client is not set up or the station delivers no picture
   */
  async snapshot(id, quality = 'balanced') {
    // one entry per camera and stream profile: a picture of the small tiles must not answer the live view;
    // unknown qualities count as "balanced", so the cache holds at most three pictures per camera
    const level = snapshotQuality(quality);
    const key = `${id}:${level}`;
    const cached = this.snapshots.get(key);
    if (cached && Date.now() - cached.ts < SNAPSHOT_CACHE_MS) {
      return cached.promise;
    }
    const promise = this.freshSnapshot(id, level);
    this.snapshots.set(key, { ts: Date.now(), promise });
    // failures are not cached; only our own entry is removed (a newer request may have replaced it)
    promise.catch(() => {
      if (this.snapshots.get(key)?.promise === promise) {
        this.snapshots.delete(key);
      }
    });
    return promise;
  }

  /**
   * A snapshot of the station, or a picture of the RTSP stream while the station repeats an old picture
   * (see the file comment).
   *
   * @param {string} id camera id
   * @param {'high'|'balanced'|'low'} level stream profile the snapshot is taken from
   * @returns {Promise<{body: Buffer, type: string}>}
   */
  async freshSnapshot(id, level) {
    const session = this.requireSession();
    if (Date.now() < (this.staleSnapshots.get(id) ?? 0)) {
      try {
        return await this.liveFrame(id);
      } catch {
        this.staleSnapshots.delete(id); // no RTSP picture either: back to the station
        this.liveFallbackPaused.set(id, Date.now() + LIVE_FALLBACK_PAUSE_MS);
      }
    }
    const snapshot = await fetchSnapshot(session, id, level);
    if (this.cfg?.streamSource === 'video') {
      return snapshot;
    }
    if (session !== this.session) {
      return snapshot;
    }
    const key = `${id}:${level}`;
    const hash = createHash('sha256').update(snapshot.body).digest('base64');
    const seen = this.snapshotHashes.get(key);
    if (seen?.hash !== hash) {
      this.snapshotHashes.set(key, { hash, since: Date.now() });
      return snapshot;
    }
    if (Date.now() - seen.since < STALE_AFTER_MS || Date.now() < (this.liveFallbackPaused.get(id) ?? 0)) {
      return snapshot;
    }
    try {
      const frame = await this.liveFrame(id);
      if (!this.staleSnapshots.has(id)) {
        console.warn(`[Surveillance] Camera ${id}: the station repeats an old snapshot, pictures are taken from the RTSP stream`);
      }
      this.staleSnapshots.set(id, Date.now() + STALE_RECHECK_MS);
      this.snapshotHashes.delete(key);
      return frame;
    } catch {
      // e.g. camera offline: the station's picture is all there is; not waiting on the stream for a while
      // also lets the idle stop end ffmpeg and its retries
      this.liveFallbackPaused.set(id, Date.now() + LIVE_FALLBACK_PAUSE_MS);
      return snapshot;
    }
  }

  /**
   * The newest picture of the RTSP stream of a camera (starts ffmpeg if it does not run yet).
   *
   * @param {string} id camera id
   * @returns {Promise<{body: Buffer, type: string}>}
   */
  async liveFrame(id) {
    const { body, type } = await this.liveCamera(id).frame();
    return { body, type };
  }

  /**
   * The on-demand live pictures of a camera (created on first use, closed by {@link SurveillanceClient#stop}).
   *
   * @param {string} id camera id
   * @returns {FrameCamera}
   * @throws {LocalizedError} when the client is not set up
   */
  liveCamera(id) {
    const session = this.requireSession();
    let camera = this.liveCameras.get(id);
    if (!camera) {
      const output = {
        width: clampNumber(this.cfg.streamWidth, STREAM_WIDTH.min, STREAM_WIDTH.max, STREAM_WIDTH.default),
        fps: clampNumber(this.cfg.streamFps, STREAM_FPS.min, STREAM_FPS.max, STREAM_FPS.default),
        spawn: this.spawn,
      };
      camera = new FrameCamera(liveProducer(session, id, output), { idleMs: LIVE_IDLE_MS, freshMs: LIVE_FRESH_MS, waitMs: LIVE_WAIT_MS });
      this.liveCameras.set(id, camera);
    }
    return camera;
  }

  /**
   * Opens the MJPEG live stream of a camera: its RTSP stream converted by ffmpeg or, with `streamSource:
   * 'mjpeg'`, the station's own MJPEG stream (see the file comment).
   * The stream slot is released when the stream closes (the MjpegHub closes it after the last viewer left).
   *
   * @param {string} id camera id
   * @returns {Promise<import('node:stream').Readable & {headers: Record<string, string>}>} multipart stream
   * @throws {LocalizedError} when too many streams are open, the client is not set up, the account may not
   *   open the live view, the station reports no RTSP/MJPEG address, ffmpeg is missing or delivers no picture
   *   or the MJPEG address does not answer
   */
  async openStream(id) {
    if (this.activeStreams >= MAX_STREAMS) {
      throw new LocalizedError('synology.tooManyStreams');
    }

    const stream =
      this.cfg?.streamSource === 'mjpeg' ? await openMjpegStream(this.requireSession(), id) : await this.liveCamera(id).openStream();
    this.activeStreams++;
    stream.on('close', () => this.activeStreams--);
    return stream;
  }

  /**
   * Opens a native video stream without decoding or converting it on the server.
   *
   * @param {string} id camera id
   * @returns {Promise<import('node:stream').PassThrough>}
   */
  async openVideo(id) {
    if (this.activeStreams >= MAX_STREAMS) {
      throw new LocalizedError('synology.tooManyStreams');
    }
    const session = this.requireSession();
    this.activeStreams++;
    try {
      const stream = await openVideoStream(session, id);
      if (session !== this.session) {
        stream.destroy();
        throw new LocalizedError('synology.videoUnavailable');
      }
      this.videoStreams.add(stream);
      stream.on('close', () => {
        this.videoStreams.delete(stream);
        this.activeStreams--;
      });
      return stream;
    } catch (err) {
      this.activeStreams--;
      throw err;
    }
  }

  /**
   * Connection info for the status display.
   *
   * @returns {{enabled: boolean, connected: boolean, error: import('../i18n/index.js').I18nText|null,
   *   cameras: number, reasonStats: Record<string, {count: number, last: number}>}}
   */
  status() {
    return {
      enabled: this.enabled,
      connected: this.connected,
      error: this.error,
      cameras: this.cameras.length,
      reasonStats: this.events.reasonStats,
    };
  }
}
