import { getRequest } from "@tanstack/react-start/server";

/** Signed-out turns allowed per address per day on the shared keyless gateway. */
const LIMIT = 20;

const dayKey = () => new Date().toISOString().slice(0, 10);

const clientAddress = () => {
  try {
    const headers = getRequest()?.headers;
    const forwarded = (headers?.get("x-forwarded-for") || "").split(",")[0].trim();
    return headers?.get("cf-connecting-ip") || headers?.get("x-real-ip") || forwarded || "";
  } catch {
    return "";
  }
};

// The raw address is never stored — only a short hash, salted with the day so the
// table cannot be used to recognise a visitor across days.
const digest = async (value) => {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes).slice(0, 12))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * Counted in this process, for the copy of the app that cannot write the count
 * down. The self-hosted deployment arrives without the platform's per-request
 * service credential, so the row cannot be written there — and falling open is
 * how a signed-out visitor used to get an unlimited supply of this machine's
 * CPU. A counter in the process is a ceiling that lasts until the next restart,
 * which is the honest trade.
 */
const LOCAL = new Map();

const localSpend = async (day, limit) => {
  const key = `${day}:${await digest(clientAddress() || "unknown")}`;
  const seen = LOCAL.get(key) || 0;
  if (seen >= limit) return false;
  LOCAL.set(key, seen + 1);
  return true;
};

/** Counts one use against the caller's daily allowance for `day`. */
const count = async (context, day, limit) => {
  let admin = null;
  try {
    admin = context.getBase44().asServiceRole;
  } catch {
    admin = null;
  }
  if (!admin) return localSpend(day, limit);

  const ip_hash = await digest(`${clientAddress() || "unknown"}:${day}`);

  try {
    const rows = await admin.entities.TrialQuota.filter({ day, ip_hash }, "-created_date", 1);
    const row = rows?.[0];

    if (!row) {
      await admin.entities.TrialQuota.create({ day, ip_hash, count: 1 });
      return true;
    }
    if ((row.count || 0) >= limit) return false;
    await admin.entities.TrialQuota.update(row.id, { count: (row.count || 0) + 1 });
    return true;
  } catch {
    // The platform refused the write too: this process keeps the ceiling instead.
    return localSpend(day, limit);
  }
};

/**
 * Counts one signed-out turn against the caller's daily allowance.
 * Returns false once the allowance is spent.
 */
export const spendTrialTurn = (context) => count(context, dayKey(), LIMIT);

export const TRIAL_LIMIT = LIMIT;

/** Signed-out generations a day: media costs far more CPU than a chat turn. */
const MEDIA_LIMIT = 3;

/**
 * Counts one signed-out media generation. Media rows are told apart from chat
 * rows by a `#media` suffix on the day, so the two allowances never eat into
 * each other (and the schema stays as it is).
 */
export const spendTrialMedia = (context) => count(context, `${dayKey()}#media`, MEDIA_LIMIT);

export const TRIAL_MEDIA_LIMIT = MEDIA_LIMIT;