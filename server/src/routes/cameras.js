/**
 * Camera routes: the camera list, single pictures (snapshots) and the MJPEG live streams of the Synology
 * Surveillance Station (see synology.js) and of Frigate (see frigate.js, the cameras with a `frigate-` id);
 * simulated pictures in demo mode.
 *
 *   GET /api/cameras               cameras as shown in the app (see cameras.js)
 *   GET /api/cameras/:id/snapshot  current picture; `?q=high|balanced|low` selects the stream profile
 *   GET /api/cameras/:id/video     native Surveillance Station video, relayed without server-side decoding
 *   GET /api/cameras/:id/stream    MJPEG live stream, shared by all viewers of a camera (see mjpeg.js); for
 *                                  the Surveillance Station the RTSP stream converted by ffmpeg
 *                                  (synology/client.js)
 */
import { fail, sendError } from './respond.js';

/** Stream profile of a snapshot when the request names none. */
const DEFAULT_QUALITY = 'balanced';

/**
 * @param {import('express').Express} app
 * @param {import('./index.js').ApiDeps} deps
 */
export function registerCameraRoutes(app, { store, demo, surveillance, frigate = null, streams, cameraList }) {
  /**
   * The integration that serves the pictures of a camera.
   *
   * @param {string} id camera id
   */
  const sourceOf = (id) => (frigate?.owns(id) ? frigate : surveillance);

  app.get('/api/cameras', (_req, res) => res.json(cameraList()));

  app.get('/api/cameras/:id/snapshot', async (req, res) => {
    const { id } = req.params;
    // every request fetches a new picture: no browser, proxy or (kiosk) web view may keep one
    res.set({ 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', Pragma: 'no-cache', Expires: '0' });
    try {
      if (store.isDemo) {
        const svg = demo.cameraSvg(id);
        if (!svg) {
          return res.status(404).end();
        }
        return res.type('image/svg+xml').send(svg);
      }
      const snapshot = await sourceOf(id).snapshot(id, String(req.query.q || DEFAULT_QUALITY));
      res.type(snapshot.type).send(snapshot.body);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/cameras/:id/stream', async (req, res) => {
    if (store.isDemo) {
      return fail(res, 404, 'cameras.noLiveStreamInDemo');
    }
    try {
      const id = String(req.params.id);
      await streams.attach(`camera:${id}`, () => sourceOf(id).openStream(id), req, res);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/cameras/:id/video', async (req, res) => {
    if (store.isDemo || frigate?.owns(req.params.id)) {
      return fail(res, 404, 'cameras.noLiveStreamInDemo');
    }
    let disconnected = false;
    res.on('close', () => {
      disconnected = true;
    });
    try {
      const stream = await surveillance.openVideo(String(req.params.id));
      if (disconnected) {
        stream.destroy();
        return;
      }
      res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.on('close', () => stream.destroy());
      stream.on('error', () => res.destroy());
      stream.on('close', () => res.end());
      stream.pipe(res);
    } catch (err) {
      if (!disconnected) {
        sendError(res, err);
      }
    }
  });
}
