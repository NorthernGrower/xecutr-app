import { secrets } from "base44:runtime";

/**
 * Server-side client for the Xecutr gateway, which runs on the same server that
 * hosts the app (deploy/gateway/). Calls are server-to-server, so browser CORS
 * never applies and provider keys stay on the deployment.
 *
 * The gateway binds to loopback and answers this machine without a credential,
 * so every call here goes there first (see gateway() below): a turn never
 * crosses the internet, and the public port is not in the path at all. A
 * deployment hosted elsewhere — the Base44 copy — cannot reach 127.0.0.1, and
 * there alone the call uses the public address with XECUTR_API_TOKEN.
 * XECUTR_API_URL points both somewhere else.
 */
const DEFAULT_BASE = "https://xecutr.cloud";

export const apiBase = () => (secrets.get("XECUTR_API_URL") || DEFAULT_BASE).replace(/\/+$/, "");

/** Nothing secret is attached unless the hop is encrypted (or running locally). */
const safeTransport = () => {
  const base = apiBase();
  return base.startsWith("https://") || isLocal(base);
};

const authHeaders = () => {
  const token = safeTransport() ? secrets.get("XECUTR_API_TOKEN") : undefined;
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const headers = () => ({ "Content-Type": "application/json", ...authHeaders() });

const isLocal = (base) => /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(base);

/** Base64 without Buffer — this runs in the Worker runtime, not Node. */
const toBase64 = (bytes) => {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
};

/** Media above this stays on the server and travels by address instead. */
const MAX_INLINE_MEDIA = 1_600_000;

/**
 * A caller's provider keys may only travel over TLS. The gateway default is a
 * plain-http address, so anything sent there would be readable on the wire.
 */
export const forwardableKeys = (keys) =>
  safeTransport() && keys && typeof keys === "object" ? keys : {};

/** Gateway and upstream errors can quote request bodies, so strip key-shaped text. */
export const redact = (text = "") =>
  String(text)
    .replace(/\b(sk-|gsk_|ghp_|gho_|github_pat_|hf_|AIza|Bearer\s+)[A-Za-z0-9._-]{6,}/g, "$1[redacted]")
    .replace(/\b[A-Za-z0-9_-]{48,}\b/g, "[redacted]");

/**
 * A refusal means the gateway did not take the call: it answers this machine on
 * loopback, and a call over the public address has to carry the deployment's
 * token. Say which, instead of leaving a bare status code.
 */
const refusal = (status, detail = "") => {
  const snippet = redact(detail).trim().slice(0, 140);
  const hint =
    status === 401 || status === 403
      ? " The gateway refused the call: it answers this server on loopback, and a call over the public address needs the deployment's XECUTR_API_TOKEN."
      : "";
  return `the gateway answered ${status}${snippet ? ` — ${snippet}` : ""}.${hint}`;
};

/** `keys` scopes the catalogue to a caller's own provider keys for this call only. */
export async function fetchProviders(keys) {
  try {
    const scoped = keys && Object.keys(keys).length > 0;
    const res = await gateway("/api/providers", {
      method: scoped ? "POST" : "GET",
      ...(scoped ? { body: JSON.stringify({ keys }) } : {}),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { providers: [], readyCount: 0, error: refusal(res.status, detail) };
    }
    const body = await res.json();
    return {
      providers: Array.isArray(body?.providers) ? body.providers : [],
      readyCount: body?.readyCount ?? 0,
      demo: Boolean(body?.demo),
    };
  } catch (err) {
    return { providers: [], readyCount: 0, error: String(err?.message || err) };
  }
}

/** One streaming turn: returns the gateway's SSE response untouched. */
export async function postChat(body) {
  const res = await gateway("/api/chat", {
    method: "POST",
    headers: { Accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
  if (res.ok) {
    return new Response(res.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      },
    });
  }

  const detail = await res.text().catch(() => "");
  throw Object.assign(new Error(refusal(res.status, detail)), { status: 502 });
}

/** POST /api/chat/abort — stop a turn the browser is no longer waiting for. */
export async function postAbort(turnId) {
  try {
    await gateway("/api/chat/abort", { method: "POST", body: JSON.stringify({ turnId }) });
  } catch {
    /* a closed reader stops the turn on the gateway side anyway */
  }
}

/** POST /api/uploads — raw bytes, referenced by id in later chat turns. */
export async function postUpload(bytes, name) {
  const res = await gateway("/api/uploads", {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "x-upload-id": crypto.randomUUID(),
      "x-upload-name": encodeURIComponent(name),
    },
    body: bytes,
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok) {
    throw Object.assign(new Error(`The gateway refused the upload (${res.status}).`), { status: 502 });
  }
  return { id: body.uploadId, name: body.name || name, size: body.size ?? bytes.byteLength };
}

/** GET /api/health — liveness probe. */
export async function fetchHealth() {
  try {
    const res = await gateway("/api/health");
    if (!res.ok) return { ok: false, error: refusal(res.status) };
    const body = await res.json();
    return { ok: Boolean(body?.ok), name: body?.name || "xecutr", time: body?.time || null };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/**
 * GET /api/telegram — whether the Telegram bot and the Siri voice endpoint are
 * set up on the gateway, and the bot's own name so the app can link to it.
 * Nothing here is secret: a bot's username is public and the webhook secret
 * never leaves the server.
 */
export async function fetchChannels() {
  try {
    const res = await gateway("/api/telegram");
    if (!res.ok) return { configured: false, bot: "", link: "", error: refusal(res.status) };
    const body = await res.json().catch(() => null);
    return {
      configured: Boolean(body?.configured),
      chats: Number(body?.chats || 0),
      bot: typeof body?.bot === "string" ? body.bot : "",
      link: typeof body?.link === "string" ? body.link : "",
      app: typeof body?.app === "string" ? body.app : "",
    };
  } catch (err) {
    return { configured: false, bot: "", link: "", error: String(err?.message || err) };
  }
}

/**
 * The gateway's loopback address when the app's API base is the public domain.
 * The gateway binds to 127.0.0.1 (deploy/gateway/server.cjs) and the copy of the
 * app on that machine reaches it there, so a turn never crosses the internet and
 * never has to prove who it is.
 */
const internalBase = () => {
  const base = apiBase();
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(base) ? base : "http://127.0.0.1:8080";
};

/**
 * One call to the gateway, on loopback first.
 *
 * The copy of the app that runs on the server itself always answers on loopback.
 * A deployment that hosts this app elsewhere — the Base44 copy — cannot reach
 * 127.0.0.1, and only there does the call go over the public address, where it
 * presents the deployment's XECUTR_API_TOKEN. The fallback is only taken when the
 * loopback attempt failed outright, so a request is never sent twice.
 */
const gateway = async (pathname, init = {}) => {
  const loopback = internalBase();
  const send = (base) =>
    fetch(`${base}${pathname}`, { ...init, headers: { ...headers(), ...(init.headers || {}) } });

  try {
    return await send(loopback);
  } catch (err) {
    if (loopback === apiBase()) throw err;
    return send(apiBase());
  }
};

/**
 * POST /api/project-files — hand the gateway a project's whole file set so it
 * writes it to its own disk and serves it on the project's subdomain.
 */
export async function postProjectFiles(body) {
  const res = await gateway("/api/project-files", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw Object.assign(new Error(payload?.error || `The gateway answered ${res.status}.`), {
      status: 502,
    });
  }
  return payload;
}

/** GET /api/project-work — what the model has left in the project's workspace. */
export async function fetchProjectWork(projectId) {
  try {
    const res = await gateway(`/api/project-work?projectId=${encodeURIComponent(projectId)}`, {
      method: "GET",
    });
    const payload = await res.json().catch(() => null);
    return {
      ok: Boolean(payload?.ok),
      found: Boolean(payload?.found),
      files: Array.isArray(payload?.files) ? payload.files : [],
    };
  } catch (err) {
    return { ok: false, found: false, files: [], error: String(err?.message || err) };
  }
}

/** GET /api/media/health — which generation models the server has loaded. */
export async function fetchMediaHealth() {
  try {
    const res = await gateway("/api/media/health");
    if (!res.ok) {
      return { ok: false, error: "The media service is not running on this server." };
    }
    return await res.json();
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** POST /api/media/jobs — queue one image or clip; the job is polled by id. */
export async function postMediaJob(body) {
  const res = await gateway("/api/media/jobs", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.id) {
    throw Object.assign(
      new Error(payload?.error || `The media service answered ${res.status}.`),
      { status: 502 },
    );
  }
  return payload;
}

/**
 * One media job's state. The bytes are pulled once the job is done: small ones
 * ride back as a data URL (so they live inside the project), larger ones by
 * address, which is all a <video> needs.
 */
export async function fetchMediaJob(id) {
  const res = await gateway(`/api/media/jobs/${encodeURIComponent(id)}`);
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload) {
    throw Object.assign(new Error(`The media service answered ${res.status}.`), { status: 502 });
  }
  if (payload.status !== "done" || !payload.file || payload.dataUrl) return payload;

  const file = encodeURIComponent(payload.file);
  // The browser loads this address; the bytes are pulled on the server, where
  // the gateway is on loopback.
  const url = `${apiBase()}/media/${file}`;
  try {
    const bytes = await gateway(`/media/${file}`);
    if (!bytes.ok) return payload;
    const type = bytes.headers.get("content-type") || "application/octet-stream";
    const data = new Uint8Array(await bytes.arrayBuffer());
    if (data.byteLength > MAX_INLINE_MEDIA) {
      return { ...payload, url, bytes: data.byteLength };
    }
    return {
      ...payload,
      url,
      bytes: data.byteLength,
      dataUrl: `data:${type};base64,${toBase64(data)}`,
    };
  } catch {
    return { ...payload, url };
  }
}

/**
 * POST /api/rea — one reverse-engineering inspection on this machine. The
 * gateway clones a public repository and reads it, so this takes a minute or two
 * and its bounds live on the server side (deploy/gateway/rea.cjs).
 */
export async function postRea(target) {
  try {
    const res = await gateway("/api/rea", {
      method: "POST",
      body: JSON.stringify({ target }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok) {
      return { ok: false, target, error: body?.error || refusal(res.status, "") };
    }
    return body;
  } catch (err) {
    return { ok: false, target, error: String(err?.message || err) };
  }
}


/**
 * GET /api/share — the guest scope's credential, asked for by the admin's page.
 * The gateway holds the value in its environment, so the app never carries it.
 */
export async function fetchShareToken() {
  try {
    const res = await gateway("/api/share", { method: "GET" });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { ok: false, error: refusal(res.status, detail) };
    }
    return await res.json();
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
