/**
 * Camera methods of the Surveillance Station Web API (verified against the "Surveillance Station Web API"
 * developer guide):
 *   - SYNO.SurveillanceStation.Camera  List             camera list
 *                                      GetSnapshot      JPEG snapshot (version 9: parameter `id`, older: `cameraId`)
 *                                      GetLiveViewPath  addresses of the live view with a stream key: `rtspPath`
 *                                                       (default, converted to MJPEG by ffmpeg) or, as option,
 *                                                       `mjpegHttpPath` (the station's own MJPEG stream)
 *
 * The MJPEG address is opened exactly as the station reports it (protocol and port of its streaming
 * service, which are not those of the Web API); on many current stations it answers with neither headers
 * nor pictures (H.265 cameras), therefore RTSP is the default (see synology/client.js).
 *
 * Stateless functions on a {@link DsmSession}; caching, limits and status live in the client (client.js).
 */
import { defaultCameraName } from '../cameras.js';
import { LocalizedError } from '../i18n/index.js';
import { readBody } from './session.js';

/** @typedef {import('./session.js').DsmSession} DsmSession */

const CAMERA_API = 'SYNO.SurveillanceStation.Camera';
/** Version of the camera API that is requested (older stations answer with their highest one). */
const CAMERA_API_VERSION = 9;
/** Stream profile of a snapshot per quality setting of the app. */
const PROFILE_TYPES = Object.freeze({ high: 0, balanced: 1, low: 2 });
/** Socket idle time of the station's MJPEG stream before it counts as broken. */
const MJPEG_TIMEOUT_MS = 15000;

/**
 * Quality setting of a snapshot: `high`, `balanced` or `low`; anything else counts as `balanced`.
 *
 * @param {unknown} quality requested quality (e.g. the `q` of the request)
 * @returns {'high'|'balanced'|'low'}
 */
export const snapshotQuality = (quality) => (Object.hasOwn(PROFILE_TYPES, String(quality)) ? String(quality) : 'balanced');

/**
 * Normalizes the answer of Camera.List. Surveillance Station versions wrap the list slightly differently,
 * so several shapes are accepted; `newName` is the name the user gave the camera.
 *
 * @param {object|object[]} data `data` of the answer
 * @returns {{id: string, name: string, enabled: boolean}[]}
 */
export function parseCameraList(data) {
  const raw = data.cameras ?? data.camera ?? data.data?.cameras ?? (Array.isArray(data) ? data : []);
  return raw.map((camera) => {
    const id = String(camera.id ?? camera.camId ?? camera.cameraId);
    // `status` codes differ between versions, so no camera is treated as disabled because of them
    return { id, name: camera.newName || camera.name || defaultCameraName(id), enabled: camera.enabled ?? true };
  });
}

/**
 * Loads the raw camera list.
 *
 * @param {DsmSession} session
 * @returns {Promise<object|object[]>} `data` of the answer (see {@link parseCameraList})
 */
export async function fetchCameraList(session) {
  return (await session.call(CAMERA_API, 'List', {}, CAMERA_API_VERSION)) || {};
}

/**
 * API error code of a JSON error answer, undefined for anything else.
 *
 * @param {Buffer} body raw answer body
 */
function apiErrorCode(body) {
  try {
    return JSON.parse(body.toString()).error?.code;
  } catch {
    return undefined;
  }
}

/**
 * Loads a JPEG snapshot. The API answers with an image on success and with JSON on errors.
 *
 * @param {DsmSession} session
 * @param {string} id camera id
 * @param {string} quality `high`, `balanced` or `low` (stream profile the picture is taken from)
 * @returns {Promise<{body: Buffer, type: string}>}
 * @throws {LocalizedError} when the station delivers no picture
 */
export function fetchSnapshot(session, id, quality) {
  const profileType = PROFILE_TYPES[snapshotQuality(quality)];
  return session.withSession(
    async () => {
      const api = session.api(CAMERA_API);
      const res = await session.open(api.path, {
        api: CAMERA_API,
        method: 'GetSnapshot',
        version: api.max >= CAMERA_API_VERSION ? CAMERA_API_VERSION : 1,
        id, // version 9
        cameraId: id, // older versions
        profileType,
        _sid: session.sid,
      });
      const body = await readBody(res);
      const type = res.headers['content-type'] || '';
      if (type.startsWith('image/')) {
        return { ok: { body, type } };
      }
      return { code: apiErrorCode(body) ?? res.statusCode };
    },
    (code) => new LocalizedError('synology.snapshotUnavailable', { code }),
  );
}

/** Host names in an RTSP address that only make sense on the NAS itself; they are replaced by the configured host. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]']);

/**
 * Checks the `rtspPath` of a live view path and makes it reachable from the app.
 *
 * @param {unknown} raw `rtspPath` reported by the station, e.g. `rtsp://<user>:<stream key>@<nas>:554/Sms=24.unicast`
 * @param {string} host configured host of the station
 * @returns {string} the RTSP address (unchanged unless it names the NAS as localhost)
 * @throws {LocalizedError} when the station reports no usable RTSP address
 */
export function rtspAddress(raw, host) {
  let url;
  try {
    url = new URL(String(raw ?? ''));
  } catch {
    throw new LocalizedError('synology.rtspPathMissing');
  }
  if (!/^rtsps?:$/.test(url.protocol) || !url.hostname) {
    throw new LocalizedError('synology.rtspPathMissing');
  }
  if (!LOCAL_HOSTS.has(url.hostname)) {
    return String(raw); // as reported: re-encoding could change the stream key
  }
  url.hostname = host;
  return url.href;
}

/**
 * Entry of a camera in the answer of GetLiveViewPath. Its addresses contain a stream key that the station
 * issues anew, so they are requested for every stream start and never stored or logged.
 *
 * @param {DsmSession} session
 * @param {string} id camera id
 * @returns {Promise<Record<string, unknown>>} e.g. `{id, rtspPath, mjpegHttpPath, …}` (empty if the station lists none)
 * @throws {LocalizedError} when the account lacks the live view privilege (code 105) or the request fails
 */
function fetchLiveView(session, id) {
  return session.withSession(
    async () => {
      const api = session.api(CAMERA_API);
      const res = await session.json(api.path, {
        api: CAMERA_API,
        method: 'GetLiveViewPath',
        version: Math.min(api.max, CAMERA_API_VERSION),
        idList: id,
        _sid: session.sid,
      });
      if (!res.success) {
        return { code: res.error?.code };
      }
      const list = Array.isArray(res.data) ? res.data : res.data?.data || [];
      return { ok: list.find((item) => String(item?.id) === String(id)) ?? list[0] ?? {} };
    },
    (code) =>
      code === 105
        ? new LocalizedError('synology.liveViewDenied')
        : new LocalizedError('synology.requestFailed', { request: `${CAMERA_API}.GetLiveViewPath`, code }),
  );
}

/**
 * RTSP address of the live view of a camera (GetLiveViewPath → `rtspPath`).
 *
 * @param {DsmSession} session
 * @param {string} id camera id
 * @returns {Promise<string>} the RTSP address including the stream key
 * @throws {LocalizedError} when the account lacks the live view privilege (code 105) or the station reports
 *   no RTSP address
 */
export async function fetchRtspUrl(session, id) {
  return rtspAddress((await fetchLiveView(session, id)).rtspPath, session.cfg.host);
}

/**
 * Checks the `mjpegHttpPath` of a live view path and makes it reachable from the app. Protocol, port, path
 * and stream key stay as reported (the MJPEG service does not run on the port of the Web API); only a host
 * that names the NAS itself is replaced and the session id is added if the address lacks one.
 *
 * @param {unknown} raw `mjpegHttpPath` reported by the station
 * @param {string} host configured host of the station
 * @param {string|null} sid session id of the login
 * @returns {URL}
 * @throws {LocalizedError} when the station reports no usable MJPEG address
 */
export function mjpegAddress(raw, host, sid) {
  let url;
  try {
    url = new URL(String(raw ?? ''));
  } catch {
    throw new LocalizedError('synology.mjpegPathMissing');
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) {
    throw new LocalizedError('synology.mjpegPathMissing');
  }
  if (LOCAL_HOSTS.has(url.hostname)) {
    url.hostname = host;
  }
  if (sid && !url.searchParams.has('_sid')) {
    url.searchParams.set('_sid', sid);
  }
  return url;
}

/**
 * Opens the station's own MJPEG live stream of a camera (GetLiveViewPath → `mjpegHttpPath`).
 *
 * @param {DsmSession} session
 * @param {string} id camera id
 * @returns {Promise<import('node:http').IncomingMessage>} the upstream response (multipart content type)
 * @throws {LocalizedError} when the account lacks the live view privilege, the station reports no MJPEG
 *   address or the address delivers no MJPEG stream in time
 */
export async function openMjpegStream(session, id) {
  const entry = await fetchLiveView(session, id);
  const url = mjpegAddress(entry.mjpegHttpPath, session.cfg.host, session.sid);
  let res;
  try {
    res = await session.openUrl(url, { timeout: MJPEG_TIMEOUT_MS });
  } catch {
    throw new LocalizedError('synology.mjpegUnavailable'); // the error text could contain the address with its key
  }
  if (res.statusCode !== 200 || !(res.headers['content-type'] || '').includes('multipart')) {
    res.resume();
    throw new LocalizedError('synology.mjpegUnavailable');
  }
  return res;
}
