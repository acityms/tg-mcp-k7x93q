import { createSign } from "node:crypto";

/**
 * Google Calendar через сервисный аккаунт (без внешних библиотек).
 *
 * Переменные окружения:
 *   GOOGLE_SERVICE_ACCOUNT_JSON — JSON-ключ сервисного аккаунта целиком
 *   GOOGLE_CALENDAR_ID          — id календаря тренера (обычно его gmail)
 * Тренер расшаривает свой календарь на email сервисного аккаунта
 * с правом «Внесение изменений в мероприятия».
 */

const SCOPE = "https://www.googleapis.com/auth/calendar";
const API = "https://www.googleapis.com/calendar/v3";

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export function gcalConfigured(): boolean {
  return Boolean(process.env.GOOGLE_SERVICE_ACCOUNT_JSON && process.env.GOOGLE_CALENDAR_ID);
}

function account(): ServiceAccount {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "";
  const sa = JSON.parse(raw) as ServiceAccount;
  if (!sa.client_email || !sa.private_key) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON: нет client_email/private_key");
  return sa;
}

export function serviceAccountEmail(): string | null {
  try {
    return account().client_email;
  } catch {
    return null;
  }
}

/** fetch с одним повтором при сетевой ошибке (таймаут соединения и т.п.), не при HTTP-ошибках. */
export async function fetchRetry(url: string, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

const calId = () => encodeURIComponent(process.env.GOOGLE_CALENDAR_ID || "");
const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

let cached: { token: string; exp: number } | null = null;

async function accessToken(): Promise<string> {
  if (cached && cached.exp - 60_000 > Date.now()) return cached.token;
  const sa = account();
  const aud = sa.token_uri || "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const unsigned =
    b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) +
    "." +
    b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud, iat: now, exp: now + 3600 }));
  const signature = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key);
  const res = await fetchRetry(aud, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(signature)}`
    })
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !data.access_token) throw new Error(`Google auth: ${data.error_description || res.status}`);
  cached = { token: data.access_token, exp: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return cached.token;
}

async function gapi<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
  const res = await fetchRetry(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 204) return { status: 204, data: null };
  const data = (await res.json().catch(() => null)) as T | null;
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    const msg = (data as { error?: { message?: string } } | null)?.error?.message;
    throw new Error(`Google Calendar ${method} ${path.split("?")[0]}: HTTP ${res.status} ${msg ?? ""}`);
  }
  return { status: res.status, data };
}

export interface Interval {
  start: number; // ms
  end: number;
}

/** Занятые интервалы календаря за период. */
export async function busyIntervals(fromISO: string, toISO: string): Promise<Interval[]> {
  const { data } = await gapi<{ calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: unknown[] }> }>(
    "POST",
    "/freeBusy",
    { timeMin: fromISO, timeMax: toISO, items: [{ id: process.env.GOOGLE_CALENDAR_ID }] }
  );
  const cal = data?.calendars?.[process.env.GOOGLE_CALENDAR_ID || ""];
  if (cal?.errors?.length) {
    throw new Error(`Google Calendar freeBusy: нет доступа к календарю (${JSON.stringify(cal.errors)})`);
  }
  return (cal?.busy ?? []).map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
}

export interface CalEvent {
  id: string;
  status?: string;
  start?: { dateTime?: string };
  end?: { dateTime?: string };
}

export async function createEvent(e: {
  summary: string;
  description: string;
  startISO: string;
  endISO: string;
  bookingId: string;
}): Promise<CalEvent> {
  const tz = process.env.TRAINER_TZ || "Europe/Moscow";
  const { data } = await gapi<CalEvent>("POST", `/calendars/${calId()}/events`, {
    summary: e.summary,
    description: e.description,
    start: { dateTime: e.startISO, timeZone: tz },
    end: { dateTime: e.endISO, timeZone: tz },
    extendedProperties: { private: { bookingId: e.bookingId } },
    reminders: { useDefault: true }
  });
  if (!data?.id) throw new Error("Google Calendar: событие не создано");
  return data;
}

/** null — события нет или оно удалено. */
export async function getEvent(eventId: string): Promise<CalEvent | null> {
  const { status, data } = await gapi<CalEvent>("GET", `/calendars/${calId()}/events/${encodeURIComponent(eventId)}`);
  if (status === 404 || status === 410 || !data || data.status === "cancelled") return null;
  return data;
}

export async function deleteEvent(eventId: string): Promise<void> {
  await gapi("DELETE", `/calendars/${calId()}/events/${encodeURIComponent(eventId)}`);
}

// ---------- Push-уведомления об изменениях календаря ----------

export interface WatchChannel {
  id: string;
  resourceId: string;
  expiration: number; // ms
}

/** Подписка: Google будет POST'ить на address при любом изменении событий календаря. */
export async function watchEvents(id: string, address: string, token: string, ttlSec: number): Promise<WatchChannel> {
  const { data } = await gapi<{ id: string; resourceId: string; expiration?: string }>(
    "POST",
    `/calendars/${calId()}/events/watch`,
    { id, type: "web_hook", address, token, params: { ttl: String(ttlSec) } }
  );
  if (!data?.resourceId) throw new Error("Google Calendar watch: нет resourceId");
  return { id: data.id, resourceId: data.resourceId, expiration: Number(data.expiration ?? Date.now() + ttlSec * 1000) };
}

export async function stopChannel(ch: WatchChannel): Promise<void> {
  await gapi("POST", "/channels/stop", { id: ch.id, resourceId: ch.resourceId });
}
