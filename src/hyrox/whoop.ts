import { randomBytes } from "node:crypto";
import type express from "express";
import { telegramRequest } from "../services/telegram-client.js";
import { kvDel, kvGet, kvSet, kvTake, setAdd, setMembers, setRemove, storeConfigured } from "./store.js";

/**
 * Интеграция с WHOOP Developer API v2 (OAuth 2.0, authorization code).
 *
 * Переменные окружения: WHOOP_CLIENT_ID, WHOOP_CLIENT_SECRET (+ Upstash, см. store.ts).
 * Redirect URL в WHOOP Developer Dashboard: <адрес сервиса>/whoop/callback
 *
 * Каждый чат подключает свой WHOOP: токены лежат в Redis по ключу whoop:tok:<chatId>.
 */

const AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const API = "https://api.prod.whoop.com/developer";
const SCOPES = "offline read:recovery read:cycles read:sleep read:profile read:workout";
const TZ = "Europe/Moscow";

const CHATS_KEY = "whoop:chats";
const tokKey = (chatId: string) => `whoop:tok:${chatId}`;
const stateKey = (state: string) => `whoop:state:${state}`;

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // ms epoch
}

export class WhoopAuthError extends Error {}

export function whoopConfigured(): boolean {
  return Boolean(process.env.WHOOP_CLIENT_ID && process.env.WHOOP_CLIENT_SECRET && storeConfigured());
}

export function publicBaseUrl(): string | null {
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  return base ? base.replace(/\/$/, "") : null;
}

function redirectUri(): string {
  return `${publicBaseUrl()}/whoop/callback`;
}

// ---------- OAuth ----------

/** Ссылка для подключения WHOOP к конкретному чату. Действует 15 минут. */
export async function createConnectLink(chatId: string): Promise<string> {
  // WHOOP требует state длиной 8 символов
  const state = randomBytes(6).toString("base64url").slice(0, 8);
  await kvSet(stateKey(state), chatId, 15 * 60);
  const q = new URLSearchParams({
    response_type: "code",
    client_id: process.env.WHOOP_CLIENT_ID || "",
    redirect_uri: redirectUri(),
    scope: SCOPES,
    state
  });
  return `${AUTH_URL}?${q.toString()}`;
}

async function tokenRequest(params: Record<string, string>): Promise<Tokens> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.WHOOP_CLIENT_ID || "",
      client_secret: process.env.WHOOP_CLIENT_SECRET || "",
      ...params
    }),
    signal: AbortSignal.timeout(10_000)
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token || !data.refresh_token) {
    const why = data.error_description || data.error || `HTTP ${res.status}`;
    if (res.status === 400 || res.status === 401) throw new WhoopAuthError(why);
    throw new Error(`WHOOP token error: ${why}`);
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (data.expires_in ?? 3600) * 1000
  };
}

export async function isConnected(chatId: string): Promise<boolean> {
  if (!whoopConfigured()) return false;
  return (await kvGet<Tokens>(tokKey(chatId))) !== null;
}

export async function connectedChats(): Promise<string[]> {
  return setMembers(CHATS_KEY);
}

export async function disconnect(chatId: string): Promise<void> {
  await kvDel(tokKey(chatId));
  await setRemove(CHATS_KEY, chatId);
}

// Refresh-токен одноразовый: два параллельных обновления сломают подключение.
const refreshing = new Map<string, Promise<Tokens>>();

async function accessToken(chatId: string, force = false): Promise<string> {
  const t = await kvGet<Tokens>(tokKey(chatId));
  if (!t) throw new WhoopAuthError("not connected");
  if (!force && t.expires_at - 60_000 > Date.now()) return t.access_token;

  let p = refreshing.get(chatId);
  if (!p) {
    p = (async () => {
      try {
        const fresh = await tokenRequest({
          grant_type: "refresh_token",
          refresh_token: t.refresh_token,
          scope: "offline"
        });
        await kvSet(tokKey(chatId), fresh);
        return fresh;
      } catch (err) {
        if (err instanceof WhoopAuthError) await disconnect(chatId);
        throw err;
      } finally {
        refreshing.delete(chatId);
      }
    })();
    refreshing.set(chatId, p);
  }
  return (await p).access_token;
}

async function api<T>(chatId: string, path: string): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(chatId, attempt > 0);
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000)
    });
    if (res.status === 401 && attempt === 0) continue; // токен протух раньше срока — обновим
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`WHOOP API ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  throw new WhoopAuthError("unauthorized");
}

export function registerWhoopRoutes(app: express.Express): void {
  app.get("/whoop/callback", async (req, res) => {
    const page = (title: string, text: string) =>
      res
        .status(200)
        .type("html")
        .send(
          `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
            `<body style="font-family:system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem">` +
            `<h2>${title}</h2><p>${text}</p></body>`
        );

    const state = String(req.query.state || "");
    const code = String(req.query.code || "");
    if (req.query.error) return page("WHOOP не подключён", "Доступ не выдан. Вернись в Telegram и попробуй /whoop_connect ещё раз.");
    if (!state || !code) return page("Ошибка", "Не хватает параметров. Начни заново: /whoop_connect в боте.");

    try {
      const chatId = await kvTake<string>(stateKey(state));
      if (!chatId) return page("Ссылка устарела", "Отправь боту /whoop_connect и открой новую ссылку.");
      const tokens = await tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri()
      });
      await kvSet(tokKey(chatId), tokens);
      await setAdd(CHATS_KEY, chatId);

      let name = "";
      try {
        const prof = await api<{ first_name?: string }>(chatId, "/v2/user/profile/basic");
        name = prof?.first_name ? `, ${prof.first_name}` : "";
      } catch {
        /* профиль не критичен */
      }
      await telegramRequest("sendMessage", {
        chat_id: chatId,
        text:
          `✅ WHOOP подключён${name}!\n\n` +
          "Теперь /today подстраивается под Recovery, /whoop показывает показатели, " +
          "а утром я пришлю тренировку сам."
      }).catch((e) => console.error("Whoop: notify failed", e));
      return page("Готово ✅", "WHOOP подключён. Можно закрыть страницу и вернуться в Telegram.");
    } catch (err) {
      console.error("Whoop callback error:", err);
      return page("Не получилось", "WHOOP не принял код. Попробуй /whoop_connect ещё раз.");
    }
  });
}

// ---------- Данные ----------

interface Cycle {
  id: number | string;
  start: string;
  score_state: string;
  score?: { strain?: number };
}
interface Recovery {
  sleep_id?: string;
  created_at?: string;
  score_state: string;
  score?: {
    user_calibrating?: boolean;
    recovery_score?: number;
    resting_heart_rate?: number;
    hrv_rmssd_milli?: number;
  };
}
interface Sleep {
  score_state: string;
  score?: {
    sleep_performance_percentage?: number;
    stage_summary?: {
      total_in_bed_time_milli?: number;
      total_awake_time_milli?: number;
    };
  };
}

export type Zone = "green" | "yellow" | "red";

export interface WhoopDay {
  /** Recovery посчитан и относится к сегодняшнему утру (по Москве) */
  fresh: boolean;
  recovery?: number;
  zone?: Zone;
  hrv?: number;
  rhr?: number;
  calibrating?: boolean;
  sleepPerf?: number;
  sleepHours?: number;
  strainToday?: number;
  strainYesterday?: number;
  recoveryDate?: string; // YYYY-MM-DD по Москве
}

export function zoneOf(score: number): Zone {
  if (score >= 67) return "green";
  if (score >= 34) return "yellow";
  return "red";
}

const moscowDay = (iso: string | Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(iso));

export async function getWhoopDay(chatId: string): Promise<WhoopDay> {
  const cycles = await api<{ records: Cycle[] }>(chatId, "/v2/cycle?limit=2");
  const [cur, prev] = cycles?.records ?? [];
  const out: WhoopDay = { fresh: false };
  if (!cur) return out;
  if (typeof cur.score?.strain === "number") out.strainToday = cur.score.strain;
  if (typeof prev?.score?.strain === "number") out.strainYesterday = prev.score.strain;

  const rec = await api<Recovery>(chatId, `/v2/cycle/${cur.id}/recovery`);
  if (!rec || rec.score_state !== "SCORED" || typeof rec.score?.recovery_score !== "number") return out;

  out.recovery = Math.round(rec.score.recovery_score);
  out.zone = zoneOf(out.recovery);
  out.hrv = rec.score.hrv_rmssd_milli != null ? Math.round(rec.score.hrv_rmssd_milli) : undefined;
  out.rhr = rec.score.resting_heart_rate != null ? Math.round(rec.score.resting_heart_rate) : undefined;
  out.calibrating = rec.score.user_calibrating;
  out.recoveryDate = moscowDay(rec.created_at || cur.start);
  out.fresh = out.recoveryDate === moscowDay(new Date(Date.now()));

  if (rec.sleep_id) {
    try {
      const sl = await api<Sleep>(chatId, `/v2/activity/sleep/${rec.sleep_id}`);
      const s = sl?.score;
      if (s?.sleep_performance_percentage != null) out.sleepPerf = Math.round(s.sleep_performance_percentage);
      const bed = s?.stage_summary?.total_in_bed_time_milli;
      const awake = s?.stage_summary?.total_awake_time_milli ?? 0;
      if (bed) out.sleepHours = Math.round(((bed - awake) / 3_600_000) * 10) / 10;
    } catch (e) {
      console.error("Whoop: sleep fetch failed", e);
    }
  }
  return out;
}

export const ZONE_EMOJI: Record<Zone, string> = { green: "🟢", yellow: "🟡", red: "🔴" };

/** Короткая строка для шапки /today. */
export function whoopHeadline(d: WhoopDay): string {
  if (!d.fresh || d.recovery == null || !d.zone) {
    return "⌚ Recovery за сегодня ещё не посчитан — синхронизируй WHOOP и нажми /today снова.";
  }
  const parts = [`${ZONE_EMOJI[d.zone]} <b>Recovery ${d.recovery}%</b>`];
  if (d.hrv != null) parts.push(`HRV ${d.hrv}`);
  if (d.rhr != null) parts.push(`пульс покоя ${d.rhr}`);
  if (d.sleepHours != null) parts.push(`сон ${d.sleepHours} ч`);
  let line = parts.join(" · ");
  if (d.calibrating) line += "\n<i>WHOOP ещё калибруется — оценки приблизительные.</i>";
  return line;
}

/** Подробный отчёт для /whoop. */
export function whoopReport(d: WhoopDay): string {
  const lines = ["<b>WHOOP</b>"];
  if (d.recovery != null && d.zone) {
    const when = d.fresh ? "сегодня" : `за ${d.recoveryDate?.split("-").reverse().slice(0, 2).join(".")}`;
    lines.push(`${ZONE_EMOJI[d.zone]} Recovery ${when}: <b>${d.recovery}%</b>`);
    if (d.hrv != null) lines.push(`HRV: ${d.hrv} мс`);
    if (d.rhr != null) lines.push(`Пульс покоя: ${d.rhr}`);
    if (!d.fresh) lines.push("<i>Сегодняшний Recovery ещё не посчитан.</i>");
  } else {
    lines.push("Recovery ещё не посчитан.");
  }
  if (d.sleepPerf != null || d.sleepHours != null) {
    const s = [d.sleepHours != null ? `${d.sleepHours} ч` : "", d.sleepPerf != null ? `performance ${d.sleepPerf}%` : ""]
      .filter(Boolean)
      .join(", ");
    lines.push(`Сон: ${s}`);
  }
  if (d.strainYesterday != null) lines.push(`Strain вчера: ${d.strainYesterday.toFixed(1)}`);
  if (d.strainToday != null) lines.push(`Strain сегодня пока: ${d.strainToday.toFixed(1)}`);
  if (d.calibrating) lines.push("<i>WHOOP ещё калибруется.</i>");
  return lines.join("\n");
}

// ---------- Данные за период (для недельной сводки) ----------

export interface WhoopRange {
  recoveries: number[];
  hrv: number[];
  sleepHours: number[];
  sleepPerf: number[];
  strain: number[];
}

/** Recovery, сон и Strain за период [start, end). Даты — ISO. */
export async function getWhoopRange(chatId: string, start: string, end: string): Promise<WhoopRange> {
  const q = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&limit=25`;
  const [rec, sleep, cyc] = await Promise.all([
    api<{ records: Recovery[] }>(chatId, `/v2/recovery?${q}`),
    api<{ records: (Sleep & { nap?: boolean })[] }>(chatId, `/v2/activity/sleep?${q}`),
    api<{ records: Cycle[] }>(chatId, `/v2/cycle?${q}`)
  ]);
  const out: WhoopRange = { recoveries: [], hrv: [], sleepHours: [], sleepPerf: [], strain: [] };
  for (const r of rec?.records ?? []) {
    if (r.score_state !== "SCORED" || !r.score) continue;
    if (r.score.recovery_score != null) out.recoveries.push(r.score.recovery_score);
    if (r.score.hrv_rmssd_milli != null) out.hrv.push(r.score.hrv_rmssd_milli);
  }
  for (const s of sleep?.records ?? []) {
    if (s.nap || s.score_state !== "SCORED" || !s.score) continue;
    if (s.score.sleep_performance_percentage != null) out.sleepPerf.push(s.score.sleep_performance_percentage);
    const bed = s.score.stage_summary?.total_in_bed_time_milli;
    if (bed) out.sleepHours.push((bed - (s.score.stage_summary?.total_awake_time_milli ?? 0)) / 3_600_000);
  }
  for (const c of cyc?.records ?? []) {
    if (typeof c.score?.strain === "number") out.strain.push(c.score.strain);
  }
  return out;
}

// ---------- Тренировки ----------

export interface WhoopWorkout {
  id: string;
  sport_name?: string;
  start: string;
  end: string;
  score_state: string;
  score?: {
    strain?: number;
    average_heart_rate?: number;
    max_heart_rate?: number;
    kilojoule?: number;
    distance_meter?: number;
    zone_durations?: Record<string, number>;
  };
}

export class WhoopScopeError extends Error {}

/** Тренировки за период [start, end). Бросает WhoopScopeError, если нет доступа read:workout. */
export async function getWorkouts(chatId: string, start: string, end: string): Promise<WhoopWorkout[]> {
  const q = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&limit=25`;
  try {
    const r = await api<{ records: WhoopWorkout[] }>(chatId, `/v2/activity/workout?${q}`);
    return (r?.records ?? []).sort((a, b) => a.start.localeCompare(b.start));
  } catch (err) {
    if (err instanceof WhoopAuthError || /HTTP 40[13]/.test(String(err))) {
      throw new WhoopScopeError("no read:workout access");
    }
    throw err;
  }
}
