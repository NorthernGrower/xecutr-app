#!/usr/bin/env python3
"""
The Xecutr media service: light Hugging Face models, CPU only.

There is no GPU on this box, so one job runs at a time and everything else
queues — that keeps the coding model responsive while an image or a clip is
being generated. Jobs are polled by id; the files they write outlive them.

  POST /api/media/jobs        {kind, prompt, steps?, size?, frames?, seed?} -> {id}
  GET  /api/media/jobs/<id>   -> {id, kind, status, progress, file?, error?, seconds}
  GET  /media/<name>          -> the bytes
  GET  /api/media/health      -> which models are configured and loaded

Environment:
  MEDIA_DATA         where generated files live      (default /data/media)
  MEDIA_IMAGE_MODEL  text-to-image model             (default stabilityai/sdxl-turbo)
  MEDIA_IMAGE_STEPS  steps for that model            (default 2)
  MEDIA_IMAGE_GUIDANCE  CFG for that model           (default 0 — turbo models are
                       distilled for unconditional guidance; an older SD1.5 model
                       wants 7 and 20+ steps instead)
  MEDIA_IMAGE_SUFFIX  asked against watermarks       (default "no signature, no
                       watermark, no text"; empty string turns it off)
  MEDIA_VIDEO_MODEL  animatediff | modelscope        (default animatediff)
  MEDIA_MUSIC_MODEL  text-to-music model             (default
                       facebook/musicgen-stereo-small — stereo, and the same
                       speed as the mono small it replaces)
  MEDIA_IDLE_UNLOAD  seconds idle before freeing RAM  (default 420)
  MEDIA_HOSTED_URL   the free-tier router on this box (default
                       http://127.0.0.1:3001/v1, FreeLLMAPI)
  FREELLM_KEY        that router's token — read from the gateway's env file
  MEDIA_IMAGE_HOSTED a model it serves, for stills (default "" — local only;
                       the keyless one it has is watermarked, so a free
                       Cloudflare Workers AI key and MEDIA_IMAGE_HOSTED=
                       @cf/black-forest-labs/flux-1-schnell is the upgrade)
  MEDIA_VIDEO_HOSTED a model it serves, for clips (default "" — local only;
                       its catalogue has no video model at all)
  MEDIA_HOSTED_TIMEOUT  seconds before a hosted request gives up (default 300)
  PORT               listen port                     (default 8090)
"""

import base64
import gc
import json
import os
import queue
import random
import threading
import time
import traceback
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

DATA = Path(os.environ.get("MEDIA_DATA", "/data/media"))
DATA.mkdir(parents=True, exist_ok=True)

IMAGE_MODEL = os.environ.get("MEDIA_IMAGE_MODEL", "stabilityai/sdxl-turbo")
IMAGE_STEPS = int(os.environ.get("MEDIA_IMAGE_STEPS", "2"))
IMAGE_GUIDANCE = float(os.environ.get("MEDIA_IMAGE_GUIDANCE", "0"))

# SDXL-turbo sometimes paints a signature, a stamp or a line of text into a
# photo-like image. It has no negative prompt to put this in (guidance is 0, so
# CFG is off and a negative prompt is never read), so the ask is appended to the
# prompt itself. Empty string turns it off.
IMAGE_SUFFIX = os.environ.get("MEDIA_IMAGE_SUFFIX", "no signature, no watermark, no text").strip()
VIDEO_MODEL = os.environ.get("MEDIA_VIDEO_MODEL", "animatediff")
IDLE_UNLOAD = int(os.environ.get("MEDIA_IDLE_UNLOAD", "420"))
PORT = int(os.environ.get("PORT", "8090"))

ANIMATEDIFF_BASE = os.environ.get("MEDIA_ANIMATEDIFF_BASE", "emilianJR/epiCRealism")
ANIMATEDIFF_ADAPTER = os.environ.get("MEDIA_ANIMATEDIFF_ADAPTER", "guoyww/animatediff-motion-adapter-v1-5-2")
ANIMATEDIFF_LORA = os.environ.get("MEDIA_ANIMATEDIFF_LORA", "ByteDance/AnimateDiff-Lightning")
ANIMATEDIFF_WEIGHTS = os.environ.get("MEDIA_ANIMATEDIFF_WEIGHTS", "animatediff_lightning_4step_diffusers.safetensors")
MODELSCOPE_MODEL = os.environ.get("MEDIA_MODELSCOPE_MODEL", "damo-vilab/text-to-video-ms-1.7b")
MUSIC_MODEL = os.environ.get("MEDIA_MUSIC_MODEL", "facebook/musicgen-stereo-small")

# --------------------------------------------------------------------------
# the hosted tier — FreeLLMAPI, the free-tier router on this box
# --------------------------------------------------------------------------
# It speaks OpenAI-shaped image and video endpoints. A model named here is tried
# before the local pipeline, and anything at all going wrong falls back to the
# local one: a hosted tier out of quota must never fail a job.
#
# Empty (the default) means this server generates everything itself. It is not
# on by default because the only image model it serves without a provider key is
# watermarked and 512 px — worse than the local 768 px pipeline. With a free
# Cloudflare Workers AI key in the router, set MEDIA_IMAGE_HOSTED to
# @cf/black-forest-labs/flux-1-schnell and FLUX takes over.
#
# No video model exists in its catalogue at all (checked: 0 video rows, and its
# endpoint answers 503 "No enabled video providers"), and its audio models are
# speech, not music — so those stay local until a provider is added.
HOSTED_API = os.environ.get("MEDIA_HOSTED_URL", "http://127.0.0.1:3001/v1").rstrip("/")
HOSTED_KEY = os.environ.get("FREELLM_KEY", "").strip()
IMAGE_HOSTED = os.environ.get("MEDIA_IMAGE_HOSTED", "").strip()
VIDEO_HOSTED = os.environ.get("MEDIA_VIDEO_HOSTED", "").strip()
HOSTED_TIMEOUT = int(os.environ.get("MEDIA_HOSTED_TIMEOUT", "300"))

LIMITS = {
    "image": {"size": (256, 1024), "steps": (1, 8)},
    "video": {"size": (256, 640), "steps": (1, 8), "frames": (8, 32)},
    "music": {"duration": (5, 480)},
}

JOBS = {}
JOBS_LOCK = threading.Lock()
QUEUE = queue.Queue()
RUNNING = threading.Event()
LAST_USED = [time.time()]

PIPES = {"image": None, "video": None, "music": None}

CONTENT_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
}


def log(*parts):
    print("[media]", *parts, flush=True)


# --------------------------------------------------------------------------
# model loading — lazy, one kind at a time, freed again when idle
# --------------------------------------------------------------------------

def load_image():
    import torch
    from diffusers import AutoPipelineForText2Image

    log(f"loading image model {IMAGE_MODEL} (this pulls several GB the first time)")
    try:
        # SD1.x pipelines take the safety checker off; SDXL ones have no such
        # argument and reject it, so the difference is tried and absorbed here.
        pipe = AutoPipelineForText2Image.from_pretrained(
            IMAGE_MODEL,
            torch_dtype=torch.float32,
            safety_checker=None,
        )
    except TypeError:
        pipe = AutoPipelineForText2Image.from_pretrained(IMAGE_MODEL, torch_dtype=torch.float32)

    # 1024 px at float32 is ~14 GB on this box; slicing keeps the peaks down so
    # the model can share the machine with whatever Ollama holds.
    for flatten in ("enable_attention_slicing", "enable_vae_slicing", "enable_vae_tiling"):
        try:
            getattr(pipe, flatten)()
        except Exception:  # noqa: BLE001 — a pipeline without that knob still runs
            pass
    pipe.set_progress_bar_config(disable=True)
    log("image model ready")
    return pipe


def load_music():
    """MusicGen (facebook/musicgen-small): a T5 text encoder plus a small audio
    decoder — the lightest open HF music model there is, and it runs on CPU."""
    import torch
    from transformers import AutoProcessor, MusicgenForConditionalGeneration

    log(f"loading music model {MUSIC_MODEL} (this pulls ~2.3 GB the first time)")
    processor = AutoProcessor.from_pretrained(MUSIC_MODEL)
    model = MusicgenForConditionalGeneration.from_pretrained(MUSIC_MODEL, torch_dtype=torch.float32)
    # 4.48 moved the audio encoder config off generation_config onto config.
    rate = getattr(getattr(model.config, "audio_encoder", None), "sampling_rate", 32000)
    log(f"music model ready ({rate} Hz)")
    return {"model": model, "processor": processor, "rate": rate}


def load_video():
    import torch

    if VIDEO_MODEL == "modelscope":
        from diffusers import TextToVideoSDPipeline

        log(f"loading video model {MODELSCOPE_MODEL}")
        pipe = TextToVideoSDPipeline.from_pretrained(MODELSCOPE_MODEL, torch_dtype=torch.float32)
        # ModelScope's pipeline defaults to 226 tokens, which this tokenizer clips.
        pipe.text_encoder.config.max_length = 226
    else:
        from diffusers import AnimateDiffPipeline, EulerDiscreteScheduler, MotionAdapter
        from huggingface_hub import hf_hub_download
        from safetensors.torch import load_file

        log(f"loading AnimateDiff-Lightning {ANIMATEDIFF_WEIGHTS} on {ANIMATEDIFF_BASE}")
        # AnimateDiff-Lightning checkpoints are complete motion modules (keys like
        # down_blocks.*.motion_modules.*), NOT LoRAs — pipe.load_lora_weights rejects
        # them with "Invalid LoRA checkpoint". ByteDance's official usage: load the
        # safetensors into a fresh MotionAdapter with load_state_dict.
        adapter = MotionAdapter()
        adapter.load_state_dict(load_file(hf_hub_download(ANIMATEDIFF_LORA, ANIMATEDIFF_WEIGHTS)))
        pipe = AnimateDiffPipeline.from_pretrained(
            ANIMATEDIFF_BASE,
            motion_adapter=adapter,
            torch_dtype=torch.float32,
        )
        pipe.scheduler = EulerDiscreteScheduler.from_config(
            pipe.scheduler.config,
            beta_schedule="linear",
            beta_start=0.00085,
            timestep_spacing="trailing",
        )
        pipe.enable_vae_slicing()

    pipe.set_progress_bar_config(disable=True)
    log("video model ready")
    return pipe


LOADERS = {"image": load_image, "video": load_video, "music": load_music}


def pipe_for(kind):
    """Load on demand, and hold only one kind of model in RAM at a time."""
    for other in PIPES:
        if other != kind and PIPES[other] is not None:
            PIPES[other] = None
            gc.collect()
    if PIPES[kind] is None:
        PIPES[kind] = LOADERS[kind]()
    LAST_USED[0] = time.time()
    return PIPES[kind]


def idle_collector():
    """Give the RAM back to Ollama when nothing has been generated for a while."""
    while True:
        time.sleep(60)
        if RUNNING.is_set() or QUEUE.qsize():
            continue
        if time.time() - LAST_USED[0] < IDLE_UNLOAD:
            continue
        if PIPES["image"] is None and PIPES["video"] is None and PIPES["music"] is None:
            continue
        PIPES["image"] = None
        PIPES["video"] = None
        gc.collect()
        log("idle — models unloaded, RAM returned")


# --------------------------------------------------------------------------
# generation
# --------------------------------------------------------------------------

def ticker(job, steps, span=(0.15, 0.95)):
    """A progress callback that also keeps /jobs honest across diffusers versions."""
    start, end = span

    def tick(_pipe, index, _timestep, callback_kwargs):
        job["progress"] = round(start + (end - start) * (index + 1) / max(1, steps), 3)
        return callback_kwargs

    return tick


def with_no_marks(prompt):
    """The prompt as the model reads it: the person's own words, then the ask
    against signatures and stamps — once, and only if they did not say it."""
    text = str(prompt or "").strip()
    if not IMAGE_SUFFIX or IMAGE_SUFFIX.lower() in text.lower():
        return text
    return f"{text}, {IMAGE_SUFFIX}"


def hosted_media(kind, payload):
    """One request to the router's media endpoint, and the bytes it returns.

    It answers {data: [{b64_json}]} or a url to fetch, depending on which
    provider answered, so both are accepted. Anything else raises, and the
    caller generates locally instead.
    """
    if not HOSTED_KEY:
        raise RuntimeError("no FREELLM_KEY on this container")

    request = urllib.request.Request(
        f"{HOSTED_API}/{kind}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"content-type": "application/json", "authorization": f"Bearer {HOSTED_KEY}"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=HOSTED_TIMEOUT) as response:
        answer = json.loads(response.read().decode("utf-8"))

    rows = answer.get("data") if isinstance(answer.get("data"), list) else []
    first = rows[0] if rows and isinstance(rows[0], dict) else {}
    encoded = answer.get("b64_json") or first.get("b64_json")
    if encoded:
        return base64.b64decode(encoded)
    link = answer.get("url") or first.get("url")
    if link:
        with urllib.request.urlopen(link, timeout=HOSTED_TIMEOUT) as response:
            return response.read()
    raise RuntimeError(f"answered without a file: {str(answer)[:160]}")


def run_image(job):
    import torch

    steps = int(job["params"].get("steps") or IMAGE_STEPS)
    size = int(job["params"].get("size") or 768)
    width = int(job["params"].get("width") or size)
    height = int(job["params"].get("height") or size)
    seed = int(job["params"].get("seed") if job["params"].get("seed") is not None else random.randrange(1, 2**31))
    job["seed"] = seed

    # The hosted tier is tried first, so the local model is not pulled into RAM
    # for a still it would never have painted. Any failure falls through.
    if IMAGE_HOSTED:
        try:
            job["progress"] = 0.2
            blob = hosted_media(
                "images/generations",
                {
                    "model": IMAGE_HOSTED,
                    "prompt": with_no_marks(job["prompt"]),
                    "size": f"{width}x{height}",
                    "n": 1,
                },
            )
            name = f"{job['id']}.jpg"
            (DATA / name).write_bytes(blob)
            job["file"] = name
            job["progress"] = 0.97
            log(f"image {job['id']} came from the hosted tier ({IMAGE_HOSTED}, {len(blob)} bytes)")
            return
        except Exception as err:  # noqa: BLE001 — the local pipeline answers instead
            log(f"hosted image failed ({type(err).__name__}: {err}) — painting it locally")

    pipe = pipe_for("image")
    generator = torch.Generator("cpu").manual_seed(seed)
    result = pipe(
        prompt=with_no_marks(job["prompt"]),
        num_inference_steps=steps,
        guidance_scale=IMAGE_GUIDANCE,
        width=width,
        height=height,
        generator=generator,
        callback_on_step_end=ticker(job, steps),
    )

    job["progress"] = 0.97
    name = f"{job['id']}.jpg"
    result.images[0].save(DATA / name, format="JPEG", quality=88)
    job["file"] = name


def run_video(job):
    import torch
    from diffusers.utils import export_to_video

    steps = int(job["params"].get("steps") or 4)
    size = int(job["params"].get("size") or 512)
    frames = int(job["params"].get("frames") or 16)
    fps = int(job["params"].get("fps") or 8)
    seed = int(job["params"].get("seed") if job["params"].get("seed") is not None else random.randrange(1, 2**31))
    job["seed"] = seed

    # Same order as the stills: a hosted clip first when one is configured,
    # then the local AnimateDiff pipeline. Its catalogue has no video model
    # today, so this is inert until a provider is added to the router.
    if VIDEO_HOSTED:
        try:
            job["progress"] = 0.15
            blob = hosted_media(
                "videos/generations",
                {
                    "model": VIDEO_HOSTED,
                    "prompt": job["prompt"],
                    "seconds": max(1, round(frames / fps)),
                },
            )
            name = f"{job['id']}.mp4"
            (DATA / name).write_bytes(blob)
            job["file"] = name
            job["progress"] = 0.97
            log(f"video {job['id']} came from the hosted tier ({VIDEO_HOSTED}, {len(blob)} bytes)")
            return
        except Exception as err:  # noqa: BLE001 — the local pipeline answers instead
            log(f"hosted video failed ({type(err).__name__}: {err}) — rendering it locally")

    pipe = pipe_for("video")
    generator = torch.Generator("cpu").manual_seed(seed)
    result = pipe(
        prompt=job["prompt"],
        num_frames=frames,
        num_inference_steps=steps,
        guidance_scale=1.0,  # Lightning checkpoints run without classifier-free guidance
        width=size,
        height=size,
        generator=generator,
        callback_on_step_end=ticker(job, steps),
    )

    job["progress"] = 0.97
    name = f"{job['id']}.mp4"
    export_to_video(result.frames[0], str(DATA / name), fps=fps)
    job["file"] = name


# MusicGen emits 50 audio tokens for every second of sound, so a requested
# duration is a token budget and the progress is how much of it has been spent.
MUSIC_TOKENS_PER_SECOND = 50


def to_mp3(wav_path):
    """Ten seconds of WAV is 640 KB; MP3 is a tenth of that, fits in a project
    file, and every browser plays it. The WAV is removed once it works."""
    import subprocess

    try:
        import imageio_ffmpeg
    except ImportError:
        return None

    out = wav_path.with_suffix(".mp3")
    try:
        subprocess.run(
            [
                imageio_ffmpeg.get_ffmpeg_exe(),
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(wav_path),
                "-b:a",
                "128k",
                str(out),
            ],
            check=True,
            timeout=120,
        )
    except Exception as err:  # noqa: BLE001 — a WAV is still a fine answer
        log(f"mp3 transcode failed, keeping the wav: {type(err).__name__}: {err}")
        return None

    wav_path.unlink(missing_ok=True)
    return out.name


# The decoder's position embeddings stop at 2048 tokens (~40 s of audio), so a
# long track is rendered window by window and crossfaded together. 30 s leaves
# room for the codebook delay pattern and still sounds continuous.
MUSIC_SEGMENT_SECONDS = 30


def crossfade(chunks, fade, np):
    """Join PCM windows along time, blending the tail of one into the head of the
    next. Channels ride on the first axis, so a mono answer (samples,) and a
    stereo one (channels, samples) both work."""
    out = chunks[0]
    for nxt in chunks[1:]:
        if fade <= 0 or nxt.shape[-1] <= fade or out.shape[-1] <= fade:
            out = np.concatenate([out, nxt], axis=-1)
            continue
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        head = nxt[..., :fade] * ramp
        tail = out[..., -fade:] * (1.0 - ramp)
        out = np.concatenate([out[..., :-fade], tail + head, nxt[..., fade:]], axis=-1)
    return out


def run_music(job):
    import wave

    import numpy as np
    import torch
    from transformers import StoppingCriteria

    pipe = pipe_for("music")
    target = int(job["params"].get("seconds") or 10)
    seed = int(job["params"].get("seed") if job["params"].get("seed") is not None else random.randrange(1, 2**31))
    job["seed"] = seed
    torch.manual_seed(seed)

    rate = int(pipe["rate"])
    window = min(MUSIC_SEGMENT_SECONDS, target)
    windows = max(1, -(-target // window))  # ceil, so the tail is never clipped
    chunks = []
    done = 0

    def progress_for(base, span, tokens):
        """Report tokens as they arrive; never stop the music early."""

        class Progress(StoppingCriteria):
            def __call__(self, input_ids, scores, **kwargs):  # noqa: ARG002 — HF's signature
                job["progress"] = round(base + span * min(1.0, input_ids.shape[-1] / tokens), 3)
                return False

        return Progress()

    log(f"music: {target}s in {windows} window(s) of up to {window}s")
    if job["params"].get("lyrics"):
        log("music: lyrics travelled with this job; the local model makes instrumentals")
    for index in range(windows):
        take = min(window, target - done)
        tokens = max(1, take * MUSIC_TOKENS_PER_SECOND)
        base = 0.12 + 0.78 * done / target
        span = 0.78 * take / target

        inputs = pipe["processor"](
            text=[job["prompt"]],
            truncation=True,
            padding=True,
            return_tensors="pt",
        )
        result = pipe["model"].generate(
            **inputs,
            do_sample=True,
            max_new_tokens=tokens,
            stopping_criteria=[progress_for(base, span, tokens)],
        )

        # A stereo model answers (channels, samples), a mono one (samples,).
        chunk = result[0].float().cpu().numpy()
        if chunk.ndim == 1:
            chunk = chunk[None, :]
        wanted = take * rate
        if chunk.shape[-1] < wanted:
            chunk = np.pad(chunk, ((0, 0), (0, wanted - chunk.shape[-1])))
        chunks.append(chunk[..., :wanted])
        done += take
        log(f"music: window {index + 1}/{windows} done ({done}s of {target}s)")

    job["progress"] = 0.93
    audio = np.clip(crossfade(chunks, rate // 12, np), -1.0, 1.0)  # ~0.08 s blend
    # 16-bit PCM: WAV written from float32 is unplayable in some browsers.
    pcm = (audio * 32767.0).astype("<i2")
    channels = audio.shape[0]

    name = f"{job['id']}.wav"
    wav_path = DATA / name
    with wave.open(str(wav_path), "wb") as out:
        out.setnchannels(channels)
        out.setsampwidth(2)
        out.setframerate(rate)
        # WAV wants the channels interleaved, and `pcm` is (channels, samples).
        out.writeframes(pcm.T.tobytes())
    job["file"] = to_mp3(wav_path) or name


def worker():
    while True:
        job = QUEUE.get()
        if job is None:
            return
        RUNNING.set()
        started = time.time()
        job["status"] = "running"
        job["progress"] = 0.05
        log(f"{job['kind']} job {job['id']} started")
        try:
            if job["kind"] == "image":
                run_image(job)
            elif job["kind"] == "video":
                run_video(job)
            else:
                run_music(job)
            job["status"] = "done"
            job["progress"] = 1.0
            log(f"{job['kind']} job {job['id']} done in {time.time() - started:.1f}s")
        except Exception as err:  # noqa: BLE001 — a failed job must never kill the worker
            job["status"] = "error"
            job["error"] = f"{type(err).__name__}: {err}"
            log(f"{job['kind']} job {job['id']} failed: {job['error']}")
            traceback.print_exc()
        finally:
            job["seconds"] = round(time.time() - started, 1)
            LAST_USED[0] = time.time()
            RUNNING.clear()
            QUEUE.task_done()


# --------------------------------------------------------------------------
# request handling
# --------------------------------------------------------------------------

def sanitise(body):
    kind = body.get("kind")
    if kind not in ("image", "video", "music"):
        raise ValueError("kind must be 'image', 'video' or 'music'")

    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        raise ValueError("prompt is required")
    if len(prompt) > 1200:
        raise ValueError("prompt is too long (1200 characters max)")

    limits = LIMITS[kind]
    params = {}

    def bounded(key, default, low, high):
        try:
            value = int(body.get(key)) if body.get(key) not in (None, "") else default
        except (TypeError, ValueError):
            value = default
        return max(low, min(high, value))

    if kind == "music":
        low, high = limits["duration"]
        params["seconds"] = bounded("seconds", 10, low, high)
        # Lyrics ride with the job for a model that can sing them. The local
        # MusicGen makes instrumentals, so it reads none of this: it is here so a
        # song model — a hosted one, or a bigger box — gets them unchanged.
        lyrics = str(body.get("lyrics") or "").strip()
        if lyrics:
            params["lyrics"] = lyrics[:4000]
        if body.get("seed") not in (None, ""):
            params["seed"] = bounded("seed", 0, 0, 2**31 - 1)
        return {"kind": kind, "prompt": prompt, "params": params}

    size_low, size_high = limits["size"]
    params["size"] = bounded("size", 768 if kind == "image" else 512, size_low, size_high)

    if kind == "image":
        # A still may be asked for in a shape (16:9, 9:16 …) as well as a size;
        # the two sides are what the pipeline takes, so they are passed through.
        for side in ("width", "height"):
            raw = body.get(side)
            if raw in (None, ""):
                continue
            try:
                value = int(raw)
            except (TypeError, ValueError):
                continue
            params[side] = max(256, min(1344, (value // 64) * 64))

    step_low, step_high = limits["steps"]
    params["steps"] = bounded("steps", IMAGE_STEPS if kind == "image" else 4, step_low, step_high)

    if kind == "video":
        frame_low, frame_high = limits["frames"]
        params["frames"] = bounded("frames", 16, frame_low, frame_high)
        params["fps"] = bounded("fps", 8, 4, 16)
    else:
        params.pop("frames", None)

    if body.get("seed") not in (None, ""):
        params["seed"] = bounded("seed", 0, 0, 2**31 - 1)

    return {"kind": kind, "prompt": prompt, "params": params}


def public_job(job):
    return {
        "id": job["id"],
        "kind": job["kind"],
        "status": job["status"],
        "progress": job.get("progress", 0.0),
        "file": job.get("file"),
        "error": job.get("error"),
        "seconds": job.get("seconds"),
        "seed": job.get("seed"),
        "prompt": job["prompt"],
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003 — quieter access log
        # Skip the media service's own health probes; args[0] can be an
        # HTTPStatus (a code, not the path), so match on the request path.
        if "/health" not in (self.path or ""):
            log(f"{self.address_string()} {fmt % args}")

    def _json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _bytes(self, path):
        name = Path(path).name
        file = DATA / name
        if not file.is_file():
            return self._json(404, {"error": "no such file"})
        data = file.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", CONTENT_TYPES.get(file.suffix.lower(), "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"

        if path == "/api/media/health":
            return self._json(
                200,
                {
                    "ok": True,
                    "device": "cpu",
                    "image_model": IMAGE_MODEL,
                    "image_steps": IMAGE_STEPS,
                    "image_guidance": IMAGE_GUIDANCE,
                    "image_suffix": IMAGE_SUFFIX,
                    "video_model": VIDEO_MODEL if VIDEO_MODEL == "modelscope" else f"AnimateDiff-Lightning/{ANIMATEDIFF_BASE}",
                    "music_model": MUSIC_MODEL,
                    "image_hosted": IMAGE_HOSTED or "off — this server paints it",
                    "video_hosted": VIDEO_HOSTED or "off — this server renders it",
                    "hosted_router": HOSTED_API if HOSTED_KEY else "no key",
                    "loaded": [k for k, v in PIPES.items() if v is not None],
                    "busy": RUNNING.is_set(),
                    "queued": QUEUE.qsize(),
                },
            )

        if path.startswith("/api/media/jobs/"):
            job_id = path.rsplit("/", 1)[-1]
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if not job:
                return self._json(404, {"error": "no such job"})
            return self._json(200, public_job(job))

        if path.startswith("/media/"):
            return self._bytes(path)

        return self._json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")

        if path != "/api/media/jobs":
            return self._json(404, {"error": "not found"})

        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            job = sanitise(json.loads(raw.decode("utf-8") or "{}"))
        except (ValueError, json.JSONDecodeError) as err:
            return self._json(400, {"error": str(err)})

        job.update({"id": uuid.uuid4().hex[:12], "status": "queued", "progress": 0.0})
        with JOBS_LOCK:
            # Jobs are kept so they can be polled; the map is bounded so a
            # long-lived service does not grow with every generation ever made.
            if len(JOBS) > 400:
                finished = [key for key, value in JOBS.items() if value["status"] in ("done", "error")]
                for key in finished[:200]:
                    JOBS.pop(key, None)
            JOBS[job["id"]] = job
        QUEUE.put(job)
        log(f"{job['kind']} job {job['id']} queued ({job['prompt'][:60]!r})")
        return self._json(202, public_job(job))


def main():
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=idle_collector, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    log(
        f"listening on 127.0.0.1:{PORT} — image {IMAGE_MODEL}, "
        f"video {VIDEO_MODEL}, files in {DATA}"
    )
    server.serve_forever()


if __name__ == "__main__":
    main()
