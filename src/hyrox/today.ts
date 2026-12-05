import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type express from "express";
import { telegramRequest } from "../services/telegram-client.js";

/**
 * Hyrox Men Open Doubles 11.02.2027 — программа на день по команде /today.
 *
 * Telegram присылает входящие сообщения на POST /telegram/webhook (webhook),
 * сервер отвечает текстом тренировки из hyrox_plan.json (лежит в корне репозитория).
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
  "/today — тренировка на сегодня\n" +
  "/tomorrow — тренировка на завтра";

interface TgUpdate {
  message?: { chat: { id: number }; text?: string };
}

function replyFor(text: string): string | null {
  const t = text.trim().toLowerCase();
  const cmd = t.split(/[\s@]/)[0];
  if (cmd === "/today" || t === "сегодня") return getDayText(0);
  if (cmd === "/tomorrow" || t === "завтра") return getDayText(1);
  if (cmd === "/start" || cmd === "/help") return HELP;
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
      reply = replyFor(msg.text);
    } catch (err) {
      console.error("Hyrox: failed to build reply:", err);
      reply = "Не удалось прочитать план тренировок. Проверь файл hyrox_plan.json на сервере.";
    }
    if (!reply) return;
    try {
      await telegramRequest("sendMessage", {
        chat_id: msg.chat.id,
        text: reply,
        parse_mode: "HTML"
      });
    } catch (err) {
      console.error("Hyrox: failed to send reply:", err);
    }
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
        { command: "tomorrow", description: "Тренировка на завтра" }
      ]
    });
    console.error(`Hyrox: webhook set to ${url}`);
  } catch (err) {
    console.error("Hyrox: failed to set webhook:", err);
  }
}
