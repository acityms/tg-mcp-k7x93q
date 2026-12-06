import { createHash } from "node:crypto";
import type express from "express";
import { telegramRequest } from "../services/telegram-client.js";
import { kvGet, kvSet } from "./store.js";
import { loadPlan, moscowDate } from "./plan.js";
import {
  cmdLog,
  cmdMark,
  cmdPr,
  handleCallback,
  knownChats,
  markButtons,
  rememberChat,
  weeklySummary,
  type Reply
} from "./diary.js";
import { annotateWeights, cmdW, cmdWeights, getAwaiting, isStrengthDay, looksLikeWeights, saveWeights } from "./weights.js";
import { diaryEnabled, getEntry } from "./diary.js";
import { adjustPlan, reviewWorkout } from "./coach.js";
import { loadPlan as rawPlan } from "./plan.js";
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


export function getDayText(offsetDays = 0): string {
  return getDayTextFor(moscowDate(offsetDays));
}

export function getDayTextFor(key: string): string {
  const p = loadPlan();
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
  "/tomorrow — тренировка на завтра\n\n" +
  "<b>Дневник</b>\n" +
  "/done 7 заметка — отметить тренировку (RPE 1–10), /done вчера 8 — за вчера\n" +
  "/skip причина — отметить пропуск\n" +
  "/log — дневник за 2 недели\n" +
  "/w 1 80; 2 24 — веса на силовой (номер упражнения и вес), /weights — прогресс\n" +
  "/pr 5 км 26:40 — записать рекорд, /pr — все рекорды\n" +
  "/week — сводка за неделю (приходит сама по воскресеньям)\n" +
  "/review — разбор сегодняшней тренировки по WHOOP (приходит сам после «Сделал»)\n" +
  "/plan — исходный план на сегодня без корректировки\n\n" +
  "<b>WHOOP</b>\n" +
  "/whoop — Recovery, HRV, пульс покоя, сон\n" +
  "/whoop_connect — подключить WHOOP\n" +
  "/whoop_disconnect — отключить WHOOP";

interface TgUpdate {
  message?: { chat: { id: number }; text?: string };
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number }; message_id: number };
  };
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
  const adjusted = await adjustPlan(chatId, moscowDate(0), plan, day);
  if (adjusted) return `${whoopHeadline(day)}\n\n${adjusted}\n\n<i>Исходный план без корректировки: /plan</i>`;
  return `${whoopHeadline(day)}\n\n${highlightZone(plan, day)}`;
}

async function replyFor(text: string, chatId: string): Promise<string | null> {
  const t = text.trim().toLowerCase();
  const cmd = t.split(/[\s@]/)[0];
  if (cmd === "/today" || t === "сегодня") return todayWithWhoop(chatId);
  if (cmd === "/tomorrow" || t === "завтра") return getDayText(1);
  if (cmd === "/plan") return getDayText(0);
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

/** Ответ на сообщение: новые команды дневника + старые команды; /today — с кнопками отметки. */
async function buildReply(text: string, chatId: string): Promise<Reply | null> {
  const t = text.trim();
  const [rawCmd, ...restParts] = t.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split("@")[0];
  const args = restParts.join(" ");
  if (cmd === "/done") return cmdMark(chatId, args, "done");
  if (cmd === "/skip") return cmdMark(chatId, args, "skipped");
  if (cmd === "/log") return cmdLog(chatId);
  if (cmd === "/pr") return cmdPr(chatId, args);
  if (cmd === "/week") return weeklySummary(chatId);
  if (cmd === "/w" || cmd === "/weights_add") return { text: await cmdW(chatId, args) };
  if (cmd === "/weights") return { text: await cmdWeights(chatId) };
  if (cmd === "/review") {
    const date = /^(вчера|yesterday)/i.test(args) ? moscowDate(-1) : moscowDate(0);
    return reviewReply(chatId, date, false).then((r) => r ?? { text: "Разбор сейчас недоступен." });
  }

  // Ответ со списком весов после силовой: «1 80\n2 24»
  if (!t.startsWith("/") && diaryEnabled() && looksLikeWeights(t)) {
    const awaiting = await getAwaiting(chatId).catch(() => null);
    const date = awaiting ?? (isStrengthDay(moscowDate(0)) ? moscowDate(0) : null);
    if (date) return { text: await saveWeights(chatId, date, t) };
  }

  const reply = await replyFor(text, chatId);
  if (reply === null) return null;
  const isToday = cmd === "/today" || t.toLowerCase() === "сегодня";
  if (!isToday) return { text: reply };
  return {
    text: await annotateWeights(chatId, moscowDate(0), reply),
    reply_markup: await markButtons(chatId, moscowDate(0))
  };
}

/**
 * Разбор тренировки по WHOOP. auto=true — после нажатия «Сделал»: молчим, если WHOOP/Claude
 * не настроены, чтобы не засорять чат.
 */
async function reviewReply(chatId: string, date: string, auto: boolean): Promise<Reply | null> {
  let entry = null;
  try {
    entry = diaryEnabled() ? await getEntry(chatId, date) : null;
  } catch {
    /* не критично */
  }
  const plan = rawPlan()[date] ? getDayTextFor(date) : null;
  const r = await reviewWorkout(chatId, date, entry, plan);
  if (auto && r.kind === "unavailable") return null;
  if (r.kind === "no_workout" || r.kind === "not_scored") {
    return { text: r.text, reply_markup: { inline_keyboard: [[{ text: "🔄 Разбор", callback_data: `a:${date}` }]] } };
  }
  return { text: r.text };
}

async function sendReview(chat: number | string, date: string, auto: boolean): Promise<void> {
  try {
    const r = await reviewReply(String(chat), date, auto);
    if (!r) return;
    await telegramRequest("sendMessage", { chat_id: chat, text: r.text, parse_mode: "HTML", reply_markup: r.reply_markup });
  } catch (err) {
    console.error("Hyrox: review failed", err);
  }
}

async function onCallback(cq: NonNullable<TgUpdate["callback_query"]>): Promise<void> {
  const chat = cq.message?.chat.id;
  if (chat === undefined || !cq.data) {
    await telegramRequest("answerCallbackQuery", { callback_query_id: cq.id }).catch(() => {});
    return;
  }
  const [kind, date] = cq.data.split(":");

  // «🔄 Разбор» — повторить разбор тренировки
  if (kind === "a" && date) {
    await telegramRequest("answerCallbackQuery", { callback_query_id: cq.id, text: "Смотрю данные WHOOP…" }).catch(() => {});
    if (cq.message) {
      await telegramRequest("editMessageReplyMarkup", {
        chat_id: chat,
        message_id: cq.message.message_id,
        reply_markup: { inline_keyboard: [] }
      }).catch(() => {});
    }
    await sendReview(chat, date, false);
    return;
  }

  let r: Awaited<ReturnType<typeof handleCallback>> = null;
  let toast = "";
  try {
    r = await handleCallback(String(chat), cq.data);
    toast = r?.toast ?? "";
  } catch (err) {
    console.error("Hyrox: callback failed", err);
    toast = "Не получилось записать, попробуй ещё раз.";
  }
  // Отвечаем на нажатие сразу — Telegram ждёт ответ недолго
  await telegramRequest("answerCallbackQuery", { callback_query_id: cq.id, text: toast }).catch(() => {});
  if (!r) return;
  if (cq.message) {
    await telegramRequest("editMessageReplyMarkup", {
      chat_id: chat,
      message_id: cq.message.message_id,
      reply_markup: r.markup ?? { inline_keyboard: [] }
    }).catch((e) => console.error("Hyrox: edit markup failed", e));
  }
  if (r.followUp) {
    await telegramRequest("sendMessage", { chat_id: chat, text: r.followUp, parse_mode: "HTML" }).catch((e) =>
      console.error("Hyrox: follow-up failed", e)
    );
  }
  // После оценки RPE — разбор тренировки по WHOOP
  if (kind === "r" && date) await sendReview(chat, date, true);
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
    if (update.callback_query) {
      await onCallback(update.callback_query);
      return;
    }
    const msg = update.message;
    if (!msg?.text) return;
    let reply: Reply | null;
    try {
      reply = await buildReply(msg.text, String(msg.chat.id));
    } catch (err) {
      console.error("Hyrox: failed to build reply:", err);
      reply = { text: "Что-то пошло не так при подготовке ответа. Попробуй ещё раз через минуту." };
    }
    if (!reply) return;
    void rememberChat(String(msg.chat.id));
    try {
      await telegramRequest("sendMessage", {
        chat_id: msg.chat.id,
        text: reply.text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: reply.reply_markup
      });
    } catch (err) {
      console.error("Hyrox: failed to send reply:", err);
    }
    // «/done 7 …» с оценкой — сразу разбор тренировки по WHOOP
    const m = msg.text.trim().match(/^\/done(?:@\S+)?\s+(вчера\s+)?(?:rpe\s*)?(10|[1-9])(?=\s|\/|$)/i);
    if (m) await sendReview(msg.chat.id, m[1] ? moscowDate(-1) : moscowDate(0), true);
  });

  registerWhoopRoutes(app);
  registerMorningRoute(app);
  registerWeeklyRoute(app);
}

/**
 * Недельная сводка: GET /hyrox/weekly?key=<MORNING_SECRET>
 * Вызывается по воскресеньям из GitHub Actions (.github/workflows/hyrox-weekly.yml).
 * Отправляется один раз за неделю каждому чату, который пользовался ботом.
 */
function registerWeeklyRoute(app: express.Express): void {
  app.get("/hyrox/weekly", async (req, res) => {
    const secret = process.env.MORNING_SECRET;
    if (!secret || req.query.key !== secret) {
      res.sendStatus(404);
      return;
    }
    const today = moscowDate(0);
    const result: Record<string, string> = {};
    let chats: string[] = [];
    try {
      chats = [...new Set([...(await knownChats()), ...(whoopConfigured() ? await connectedChats() : [])])];
    } catch (err) {
      res.json({ ok: false, reason: String(err) });
      return;
    }
    for (const chatId of chats) {
      const sentKey = `hyrox:weekly:${chatId}:${today}`;
      try {
        if (await kvGet(sentKey)) {
          result[chatId] = "already sent";
          continue;
        }
        const r = await weeklySummary(chatId, today);
        await telegramRequest("sendMessage", { chat_id: chatId, text: r.text, parse_mode: "HTML" });
        await kvSet(sentKey, 1, 3 * 86_400);
        result[chatId] = "sent";
      } catch (err) {
        console.error("Hyrox weekly failed for", chatId, err);
        result[chatId] = "error";
      }
    }
    res.json({ ok: true, date: today, result });
  });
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
        const text = `☀️ Доброе утро!\n\n${await annotateWeights(chatId, today, await todayWithWhoop(chatId, day))}`;
        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: await markButtons(chatId, today)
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
      allowed_updates: ["message", "callback_query"]
    });
    await telegramRequest("setMyCommands", {
      commands: [
        { command: "today", description: "Тренировка на сегодня" },
        { command: "tomorrow", description: "Тренировка на завтра" },
        { command: "done", description: "Отметить тренировку: /done 7 заметка" },
        { command: "skip", description: "Отметить пропуск" },
        { command: "log", description: "Дневник за 2 недели" },
        { command: "w", description: "Записать веса: /w 1 80; 2 24" },
        { command: "weights", description: "Прогресс по весам" },
        { command: "pr", description: "Личные рекорды" },
        { command: "week", description: "Сводка за неделю" },
        { command: "review", description: "Разбор тренировки по WHOOP" },
        { command: "plan", description: "Исходный план на сегодня" },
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
