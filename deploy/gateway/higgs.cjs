'use strict';

/**
 * The OpenHiggsfield platform adapter.
 *
 * The studio at /higgs (deploy/apps/open-higgsfield) generates through two
 * calls against a platform, authorised with `Authorization: Key <id:secret>`:
 *
 *   POST <base>/<model>              {prompt, resolution, duration, …}
 *       -> {request_id, status}
 *   GET  <base>/requests/<id>/status
 *       -> {status, images: [{url}]} or {video: {url}}, error}
 *
 * This answers both from the media service this machine already runs
 * (deploy/media), so the studio's own model list drives the models that live
 * here instead of a paid generation API.
 *
 * The studio's model names are rich — Flux, Kling, Seedance, Soul … — and this
 * box has one image model and one video model. A model name therefore chooses
 * only what is made: a still, or a clip. A still is made at the size and shape
 * the studio asked for; a clip is one second long whatever it asked for, because
 * that is what this CPU finishes inside the studio's ten-minute watch. What the models
 * cannot do at all (a start frame, a reference video, sound) is dropped rather
 * than failed, so a generation always comes back with something to look at.
 *
 * Environment:
 *   HIGGS_ADAPTER_KEY  the key the studio must send, as `id:secret` (required)
 *   HIGGS_PUBLIC_BASE  where /media/<file> is public (default https://<APP_DOMAIN>)
 */

/** Seconds the studio asks for, made at this many frames per second. */
const CLIP_FPS = 8;

/**
 * What a clip costs here, measured: AnimateDiff-Lightning at 512 px and four
 * steps spends over eight minutes on its first step alone, so the studio's
 * ten-minute watch would give up on it. One second at 320 px in two steps comes
 * back in a few minutes, which is what this box can promise.
 */
const CLIP_FRAMES = 8;
const CLIP_STEPS = 2;
const CLIP_SIZE = 320;

/** The media service takes at most 1200 characters of prompt. */
const MAX_PROMPT = 1200;

/**
 * Every still comes back at 768 px, whatever resolution the studio asks for.
 * 1024 was measured too: 97 s against 37 s, and the extra detail is not worth
 * three times the wait on this box. The shape below keeps that pixel count, so a
 * 16:9 still is 1024x576 and costs the same as a 768 square.
 */
const IMAGE_SIZE = 768;

/** The shapes the studio offers, as a width-to-height ratio. */
const ASPECT = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:3': 4 / 3, '3:4': 3 / 4 };

/**
 * A still in the shape it was asked for. The pixel count is held at `size`
 * squared, so 16:9 costs what a square of that size costs — the wait stays
 * predictable and the model is not asked for a canvas it was never trained on.
 */
const shapeFor = (size, aspect) => {
  const ratio = ASPECT[String(aspect || '').toLowerCase()] || 1;
  const root = Math.sqrt(ratio);
  const side = (value) => Math.max(256, Math.min(1344, Math.round(value / 64) * 64));
  return { width: side(size * root), height: side(size / root) };
};

/** The media service's statuses, in the words the studio's poll understands. */
const STATE = { queued: 'queued', running: 'running', done: 'completed', error: 'failed' };

module.exports = function createHiggs(options) {
  const media = String(options.media).replace(/\/+$/, '');
  const key = String(options.key || '').trim();
  const publicBase = String(options.publicBase || '').replace(/\/+$/, '');
  const readBody = options.readBody;
  const unload = options.unload || (() => Promise.resolve());
  /** Whether a request came from this machine, decided by its socket, not a header. */
  const internal = typeof options.internal === 'function' ? options.internal : () => false;

  const send = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  };

  const refuse = (res, status, detail) => send(res, status, { detail });

  /** One call to the media service, as JSON. Its own words become the detail. */
  const callMedia = async (pathname, init) => {
    const response = await fetch(`${media}${pathname}`, init);
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const detail = payload && (payload.error || payload.detail);
      const error = new Error(detail || `the media service answered ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return payload || {};
  };

  /**
   * Every clip path the studio's catalog builds contains "video" —
   * `…/text-to-video`, `…/image-to-video`, `…/reference-to-video`,
   * `…/video-extend`, `kling-video/v3/motion-control/…`. Everything else in the
   * catalog is a still.
   */
  const isClip = (model) => /video|motion-control|camera-control/i.test(model);

  const jobFor = (model, body) => {
    const prompt = String(body.prompt || '').trim().slice(0, MAX_PROMPT);
    if (!prompt) throw new Error('a prompt is required');

    if (isClip(model)) {
      // The seconds the studio asked for are what this box cannot give; the
      // clip it gets is one second, and asking for ten changes nothing.
      return {
        kind: 'video',
        prompt,
        size: CLIP_SIZE,
        frames: CLIP_FRAMES,
        fps: CLIP_FPS,
        steps: CLIP_STEPS,
      };
    }
    // The studio's resolution is a wish; 768 px is what this box is set to.
    return { kind: 'image', prompt, size: IMAGE_SIZE, ...shapeFor(IMAGE_SIZE, body.aspect_ratio) };
  };

  const publicUrl = (file) => (file ? `${publicBase}/media/${encodeURIComponent(file)}` : '');

  /**
   * The studio runs on this machine and calls the gateway on loopback, so it is
   * let through without a key: there is nothing to buy here, and asking the
   * person for a key to reach their own server is a needless wall.
   *
   * A request through the public host is a different thing — it arrives through
   * the proxy, so it is not internal — and that one has to present
   * HIGGS_ADAPTER_KEY, or anyone on the internet could spend this box's CPU.
   * That is decided by the socket and by whether the proxy relayed it, never by
   * a header the caller chose.
   */
  const authorised = (req) => {
    if (internal(req)) return true;
    if (!key) return false;
    const header = String(req.headers.authorization || '').trim();
    const match = /^Key\s+(.+)$/i.exec(header);
    return Boolean(match) && match[1].trim() === key;
  };

  const health = (res) =>
    send(res, 200, {
      ok: true,
      key: Boolean(key),
      media,
      base: publicBase,
      detail: key
        ? 'this machine may call without a key; anything through the public host needs one'
        : 'no key set: only this machine may call the adapter',
    });

  /** POST /api/higgs/<model> — queue one still or one clip, return its id. */
  const submit = async (model, req, res) => {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch (err) {
      if (err?.tooLarge) return refuse(res, 413, 'That request body is too large.');
      return refuse(res, 400, 'the request body is not JSON');
    }

    let job;
    try {
      job = jobFor(model, body);
    } catch (err) {
      return refuse(res, 400, err?.message || String(err));
    }

    // The image and clip models want the RAM Ollama is holding between turns.
    await Promise.race([unload(), new Promise((resolve) => setTimeout(resolve, 2000))]);

    try {
      const queued = await callMedia('/api/media/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(job),
      });
      if (!queued.id) return refuse(res, 502, 'the media service did not queue the job');
      send(res, 200, { request_id: queued.id, status: 'queued', status_url: '', cancel_url: '' });
    } catch (err) {
      refuse(res, 502, err?.message || String(err));
    }
  };

  /** GET /api/higgs/requests/<id>/status — what the job has produced so far. */
  const status = async (id, res) => {
    let job;
    try {
      job = await callMedia(`/api/media/jobs/${encodeURIComponent(id)}`);
    } catch (err) {
      // A job the media service no longer knows is over, not worth retrying.
      if (err?.status === 404) {
        return send(res, 200, {
          request_id: id,
          status: 'failed',
          error: 'That request is no longer on this server.',
        });
      }
      return refuse(res, 502, err?.message || String(err));
    }

    const state = STATE[job.status] || 'running';
    const payload = { request_id: id, status: state };
    const url = publicUrl(job.file);

    if (state === 'completed' && url) {
      // The studio renders an image list or a video element, by surface.
      if (job.kind === 'video') payload.video = { url };
      else payload.images = [{ url }];
    }
    if (job.status === 'error') payload.error = job.error || 'generation failed';

    send(res, 200, payload);
  };

  const handle = async (pathname, req, res) => {
    try {
      if (pathname === '/api/higgs/health' && req.method === 'GET') return health(res);

      if (!authorised(req)) {
        return refuse(
          res,
          401,
          key
            ? 'A platform key is required (Authorization: Key id:secret).'
            : 'Only this machine may generate: no HIGGS_ADAPTER_KEY is set for public calls.',
        );
      }

      const asked = /^\/api\/higgs\/requests\/([^/]+)\/status$/.exec(pathname);
      if (asked && req.method === 'GET') return await status(decodeURIComponent(asked[1]), res);

      if (req.method === 'POST') {
        const model = pathname.replace(/^\/api\/higgs\//, '').replace(/\/+$/, '');
        if (!model || model.includes('..')) return refuse(res, 400, 'Invalid model');
        return await submit(model, req, res);
      }

      return refuse(res, 404, 'Not found');
    } catch (err) {
      if (!res.headersSent) refuse(res, 500, err?.message || String(err));
      return undefined;
    }
  };

  return { handle };
};
