/** Decodes the length-prefixed WebSocket messages relayed by the server. */
export class VideoRecords {
  private pending = new Uint8Array(0);

  push(chunk: Uint8Array, receive: (record: Uint8Array) => void) {
    const data = new Uint8Array(this.pending.length + chunk.length);
    data.set(this.pending);
    data.set(chunk, this.pending.length);
    let offset = 0;
    while (data.length - offset >= 4) {
      const length = new DataView(data.buffer, offset, 4).getUint32(0);
      if (length > 8 * 1024 * 1024 || length < 4) throw new Error('Invalid video record');
      if (data.length - offset - 4 < length) break;
      receive(data.subarray(offset + 4, offset + 4 + length));
      offset += 4 + length;
    }
    this.pending = data.slice(offset);
  }
}

/** Split a Synology message into its metadata and media fragment. */
export function videoMessage(record: Uint8Array) {
  if (record.length < 4) throw new Error('Invalid video message');
  const end = new DataView(record.buffer, record.byteOffset, 4).getUint32(0);
  if (end < 4 || end > record.length) throw new Error('Invalid video header');
  return { fields: new URLSearchParams(new TextDecoder().decode(record.subarray(4, end))), body: record.slice(end) };
}

/** Play fragmented video received over the authenticated HomeApp HTTP connection. */
export function playSynologyVideo(video: HTMLVideoElement, url: string, onReady: () => void, onError: () => void) {
  const abort = new AbortController();
  const media = new MediaSource();
  const objectUrl = URL.createObjectURL(media);
  let stopped = false;
  let source: SourceBuffer | null = null;
  let mime: string | null = null;
  let timer: ReturnType<typeof setTimeout>;
  const queue: Uint8Array<ArrayBuffer>[] = [];
  let queuedBytes = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    abort.abort();
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  };
  const fail = (reason?: unknown) => {
    if (stopped) return;
    console.warn('[Surveillance] Native video unavailable:', reason instanceof Error ? reason.message : 'Playback failed');
    stop();
    onError();
  };
  const watchdog = () => {
    clearTimeout(timer);
    timer = setTimeout(() => fail(new Error('Video timed out')), 15000);
  };
  const append = () => {
    if (stopped || !source || source.updating || media.readyState !== 'open') return;
    try {
      const ranges = source.buffered;
      if (ranges.length) {
        const end = ranges.end(ranges.length - 1);
        if (end - video.currentTime > 3) video.currentTime = Math.max(ranges.start(0), end - 0.5);
        if (video.currentTime - ranges.start(0) > 10) {
          source.remove(ranges.start(0), video.currentTime - 2);
          return;
        }
      }
      const next = queue.shift();
      if (next) {
        queuedBytes -= next.length;
        source.appendBuffer(next);
      }
    } catch (error) {
      fail(error);
    }
  };
  const initSource = () => {
    if (stopped || source || !mime || media.readyState !== 'open') return;
    try {
      source = media.addSourceBuffer(mime);
      source.mode = 'sequence';
      source.addEventListener('updateend', append);
      source.addEventListener('error', fail);
      append();
    } catch (error) {
      fail(error);
    }
  };
  const accept = (record: Uint8Array) => {
    const { fields, body } = videoMessage(record);
    if (fields.has('close')) throw new Error('Video stream closed');
    const codec = fields.get('vdoCodec')?.toUpperCase();
    if (codec) {
      if (mime) throw new Error('Video codec changed');
      if (codec === 'H264' || codec === 'AVC1') mime = 'video/mp4; codecs="avc1.42e028"';
      else if (codec === 'H265') mime = 'video/mp4; codecs="hev1.1.6.L93.B0"';
      else throw new Error('Unsupported video codec');
      if (!MediaSource.isTypeSupported(mime)) throw new Error('Unsupported video codec');
      initSource();
    } else if (fields.get('mediaType') === '1' && body.length) {
      if (!mime) throw new Error('Missing video codec');
      watchdog();
      queuedBytes += body.length;
      if (queuedBytes > 8 * 1024 * 1024) throw new Error('Video buffer overflow');
      queue.push(body);
      append();
    }
  };

  video.muted = true;
  video.playsInline = true;
  video.src = objectUrl;
  video.addEventListener('canplay', onReady);
  video.addEventListener('error', fail);
  media.addEventListener('sourceopen', initSource);
  watchdog();
  void (async () => {
    try {
      const response = await fetch(url, { signal: abort.signal, cache: 'no-store' });
      if (!response.ok || !response.body) throw new Error('Video request failed');
      const reader = response.body.getReader();
      const records = new VideoRecords();
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Video stream ended');
        records.push(value, accept);
      }
    } catch (error) {
      fail(error);
    }
  })();
  void video.play().catch(fail);
  return () => {
    video.removeEventListener('canplay', onReady);
    video.removeEventListener('error', fail);
    stop();
  };
}
