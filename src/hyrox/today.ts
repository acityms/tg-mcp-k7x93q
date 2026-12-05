import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type express from "express";
import { telegramRequest } from "../services/telegram-client.js";
import { kvGet, kvSet } from "./store.js";
import {
  WhoopAuthError,
  ZONE_EMOJI,
  connectedChats,
  createConnectLink,
  disconnect,
  getWhoopDay,
  isConnected,
  publicBaseUrl,
  registerWhoopRoutes,
  whoopConfigured,
  whoopHeadline,
  whoopReport,
  type WhoopDay
} from "./whoop.js";

/**
 * Hyrox Men Open Doubles 11.02.2027 — программа на день по команде /today.
 *
 * Telegram присылает входящие сообщения на POST /telegram/webhook (webhook),
 * сервер отвечает текстом тренировки из hyrox_plan.json (лежит в корне репозитория).
 * WHOOP (whoop.ts): /today показывает Recovery и выделяет подходящий вариант из блока
 * «По Recovery», /whoop — показатели, утреннее сообщение — GET /hyrox/morning.
 *
 * Webhook регистрируется автоматически при старте, если Render задал RENDER_EXTERNAL_URL
 * (или задан PUBLIC_URL). Отключить: HYROX_WEBHOOK=off.
 *
 * Важно: пока webhook включён, инструмент telegram_get_updates не работает
 * (Telegram не отдаёт getUpdates при активном webhook). Отправка сообщений работает как раньше.
 */

// Темп теста 5 км (мин:сек на км). Можно переопределить переменной окружения PACE_5K.
const DEFAULT_PACE_5K = "6:50";
const TZ = "Europe/Moscow";

type Plan = Record<string, string>;

let plan: Plan | null = null;
function loadPlan(): Plan {
  if (!plan) {
    const file = path.resolve(process.cwd(), "hyrox_plan.json");
    plan = JSON.parse(readFileSync(file, "utf-8")) as Plan;
  }
  return plan;
}

function toSec(pace: string): number {
  const [m, s] = pace.trim().split(":").map(Number);
  return m * 60 + s;
}

function fmt(sec: number): string {
  const r = Math.round(sec);
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, "0")}`;
}

function paces(): Record<string, string> {
  const raw = process.env.PACE_5K || DEFAULT_PACE_5K;
  if (!raw || raw === "none") {
    return {
      "{P5K+10}": "5К +10 с/км",
      "{P5K+15}": "5К +15 с/км",
      "{P5K}": "5К",
      "{EASY}": "5К +60–90 с/км",
      "{TEMPO}": "5К +15–20 с/км",
      "{HYROX}": "5К +20–30 с/км"
    };
  }
  const p = toSec(raw);
  const rng = (a: number, b: number) => `${fmt(p + a)}–${fmt(p + b)}/км`;
  return {
    "{P5K+10}": `${fmt(p + 10)}/км`,
    "{P5K+15}": `${fmt(p + 15)}/км`,
    "{P5K}": `${fmt(p)}/км`,
    "{EASY}": rng(60, 90),
    "{TEMPO}": rng(15, 20),
    "{HYROX}": rng(20, 30)
  };
}

/** Дата YYYY-MM-DD по Москве со смещением в днях. */
function moscowDate(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
}

export function getDayText(offsetDays = 0): string {
  const p = loadPlan();
  const key = moscowDate(offsetDays);
  let text = p[key];
  if (text === undefined) {
    const keys = Object.keys(p).sort();
    if (key < keys[0]) return "Подготовка ещё не началась — старт 05.12.";
    return "Старт позади 🏁 План закончился. Отдыхай и восстанавливайся!";
  }
  for (const [k, v] of Object.entries(paces())) {
    text = text.split(k).join(v);
  }
  return text;
}

const HELP =
  "Привет! Я присылаю программу подготовки к Hyrox Doubles 11.02.\n\n" +
  "/today — тренировка на сегодня (с учётом WHOOP Recovery)\n" +
  "/tomorrow — тренировка на завтра\n" +
  "/whoop — Recovery, HRV, пульс покоя, сон\n" +
  "/whoop_connect — подключить WHOOP\n" +
  "/whoop_disconnect — отключить WHOOP";

interface TgUpdate {
  message?: { chat: { id: number }; text?: string };
}

/**
 * Выделяет в блоке «По Recovery» строку, которая подходит под сегодняшнюю зону.
 * Строки в плане начинаются с эмодзи зон: «🟢 …», «🟢🟡 …», «🔴 …».
 */
export function highlightZone(text: string, d: WhoopDay): string {
  if (!d.fresh || !d.zone) return text;
  const emoji = ZONE_EMOJI[d.zone];
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.includes("По Recovery"));
  if (start === -1) return text;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^((?:🟢|🟡|🔴)+)\s*(.*)$/u);
    if (!m) {
      if (lines[i].trim() === "") break;
      continue;
    }
    if (m[1].includes(emoji)) {
      lines[i] = `👉 <b>${m[1]} ${m[2]}</b>`;
      break;
    }
  }
  return lines.join("\n");
}

/** Данные WHOOP для чата или null, если не подключён / не ответил. */
async function whoopFor(chatId: string): Promise<WhoopDay | null> {
  if (!whoopConfigured()) return null;
  try {
    if (!(await isConnected(chatId))) return null;
    return await getWhoopDay(chatId);
  } catch (err) {
    console.error("Whoop: fetch failed", err);
    return null;
  }
}

/** Тренировка на сегодня + шапка WHOOP. */
export async function todayWithWhoop(chatId: string, d?: WhoopDay | null): Promise<string> {
  const plan = getDayText(0);
  const day = d === undefined ? await whoopFor(chatId) : d;
  if (!day) return plan;
  return `${whoopHeadline(day)}\n\n${highlightZone(plan, day)}`;
}

async function replyFor(text: string, chatId: string): Promise<string | null> {
  const t = text.trim().toLowerCase();
  const cmd = t.split(/[\s@]/)[0];
  if (cmd === "/today" || t === "сегодня") return todayWithWhoop(chatId);
  if (cmd === "/tomorrow" || t === "завтра") return getDayText(1);
  if (cmd === "/start" || cmd === "/help") return HELP;

  if (cmd === "/whoop_connect") {
    if (!whoopConfigured() || !publicBaseUrl()) {
      return "WHOOP на сервере ещё не настроен: нужны WHOOP_CLIENT_ID, WHOOP_CLIENT_SECRET и Upstash Redis.";
    }
    const link = await createConnectLink(chatId);
    return `Открой ссылку, войди в WHOOP и разреши доступ (ссылка действует 15 минут):\n\n<a href="${link}">Подключить WHOOP</a>`;
  }
  if (cmd === "/whoop_disconnect") {
    if (whoopConfigured()) await disconnect(chatId);
    return "WHOOP отключён. Подключить снова — /whoop_connect.";
  }
  if (cmd === "/whoop" || t === "whoop") {
    if (!whoopConfigured()) return "WHOOP на сервере ещё не настроен.";
    if (!(await isConnected(chatId))) return "WHOOP не подключён. Отправь /whoop_connect.";
    try {
      return whoopReport(await getWhoopDay(chatId));
    } catch (err) {
      if (err instanceof WhoopAuthError) return "Доступ к WHOOP пропал. Подключи заново: /whoop_connect.";
      console.error("Whoop: /whoop failed", err);
      return "WHOOP сейчас не отвечает, попробуй через пару минут.";
    }
  }
  return null;
}

/** Секрет webhook выводится из токена, чтобы не заводить отдельную переменную. */
function webhookSecret(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  return createHash("sha256").update(`hyrox-webhook:${token}`).digest("hex").slice(0, 48);
}

export function registerHyroxWebhook(app: express.Express): void {
  app.post("/telegram/webhook", async (req, res) => {
    if (req.get("X-Telegram-Bot-Api-Secret-Token") !== webhookSecret()) {
      res.sendStatus(401);
      return;
    }
    // Отвечаем Telegram сразу, чтобы он не повторял доставку
    res.sendStatus(200);

    const update = req.body as TgUpdate;
    const msg = update.message;
    if (!msg?.text) return;
    let reply: string | null;
    try {
      reply = await replyFor(msg.text, String(msg.chat.id));
    } catch (err) {
      console.error("Hyrox: failed to build reply:", err);
      reply = "Что-то пошло не так при подготовке ответа. Попробуй ещё раз через минуту.";
    }
    if (!reply) return;
    try {
      await telegramRequest("sendMessage", {
        chat_id: msg.chat.id,
        text: reply,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true }
      });
    } catch (err) {
      console.error("Hyrox: failed to send reply:", err);
    }
  });

  registerWhoopRoutes(app);
  registerMorningRoute(app);
}

/**
 * Утреннее сообщение: GET /hyrox/morning?key=<MORNING_SECRET>[&final=1]
 *
 * Вызывается по расписанию (GitHub Actions, см. .github/workflows/hyrox-morning.yml)
 * несколько раз за утро. Каждому чату с подключённым WHOOP отправляется одно сообщение в день:
 * как только Recovery посчитан, а при final=1 — в любом случае.
 */
function registerMorningRoute(app: express.Express): void {
  app.get("/hyrox/morning", async (req, res) => {
    const secret = process.env.MORNING_SECRET;
    if (!secret || req.query.key !== secret) {
      res.sendStatus(404);
      return;
    }
    if (!whoopConfigured()) {
      res.json({ ok: false, reason: "whoop not configured" });
      return;
    }
    const final = req.query.final === "1";
    const today = moscowDate(0);
    const result: Record<string, string> = {};
    for (const chatId of await connectedChats()) {
      const sentKey = `hyrox:morning:${chatId}:${today}`;
      try {
        if (await kvGet(sentKey)) {
          result[chatId] = "already sent";
          continue;
        }
        const day = await whoopFor(chatId);
        if (!day?.fresh && !final) {
          result[chatId] = "waiting for recovery";
          continue;
        }
        const text = `☀️ Доброе утро!\n\n${await todayWithWhoop(chatId, day)}`;
        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true }
        });
        await kvSet(sentKey, 1, 2 * 86_400);
        result[chatId] = day?.fresh ? "sent" : "sent without recovery";
      } catch (err) {
        console.error("Hyrox morning failed for", chatId, err);
        result[chatId] = "error";
      }
    }
    res.json({ ok: true, date: today, final, result });
  });
}

/** Регистрирует webhook и меню команд у Telegram. Вызывается при старте сервера. */
export async function setupHyroxWebhook(): Promise<void> {
  if ((process.env.HYROX_WEBHOOK || "").toLowerCase() === "off") return;
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base || !process.env.TELEGRAM_BOT_TOKEN) {
    console.error("Hyrox: webhook not set (no PUBLIC_URL/RENDER_EXTERNAL_URL or token).");
    return;
  }
  const url = `${base.replace(/\/$/, "")}/telegram/webhook`;
  try {
    await telegramRequest("setWebhook", {
      url,
      secret_token: webhookSecret(),
      allowed_updates: ["message"]
    });
    await telegramRequest("setMyCommands", {
      commands: [
        { command: "today", description: "Тренировка на сегодня" },
        { command: "tomorrow", description: "Тренировка на завтра" },
        { command: "whoop", description: "Recovery, HRV, сон из WHOOP" },
        { command: "whoop_connect", description: "Подключить WHOOP" },
        { command: "whoop_disconnect", description: "Отключить WHOOP" }
      ]
    });
    console.error(`Hyrox: webhook set to ${url}`);
  } catch (err) {
    console.error("Hyrox: failed to set webhook:", err);
  }
}
