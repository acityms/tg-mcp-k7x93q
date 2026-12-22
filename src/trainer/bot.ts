import { createHash, randomBytes } from "node:crypto";
import type express from "express";
import { TELEGRAM_API_BASE } from "../constants.js";
import { kvDel, kvGet, kvSet, kvSetNX, setAdd, setMembers, setRemove, storeConfigured } from "../hyrox/store.js";
import {
  busyIntervals,
  createEvent,
  deleteEvent,
  fetchRetry,
  gcalConfigured,
  getEvent,
  serviceAccountEmail,
  stopChannel,
  watchEvents,
  type Interval,
  type WatchChannel
} from "./gcal.js";

/**
 * Бот записи на персональные тренировки.
 *
 * Клиент: /start → имя → «📅 Записаться» (свободные окна на 14 дней из Google Calendar) →
 * событие в календаре тренера; «🗓 Мои тренировки» — список и отмена.
 * Напоминания за 24 ч (с кнопками «Буду / Отменить») и за 2 ч — через GET /trainer/cron.
 * Если тренер удалил или перенёс событие в календаре — клиент получает уведомление.
 *
 * Окружение: TRAINER_BOT_TOKEN, GOOGLE_SERVICE_ACCOUNT_JSON, GOOGLE_CALENDAR_ID, TRAINER_CHAT_ID,
 * MORNING_SECRET (ключ для cron), Upstash (общий с Hyrox-ботом).
 * Настройки (необязательно): TRAINER_DAY_START=7, TRAINER_DAY_END=21, TRAINER_SLOT_MIN=60,
 * TRAINER_MIN_NOTICE_H=3, TRAINER_CANCEL_H=12, TRAINER_MAX_BOOKINGS=3, TRAINER_DAYS=14.
 */

// ---------- Настройки ----------

const num = (name: string, def: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== "" && process.env[name] !== undefined ? v : def;
};
const cfg = () => ({
  dayStart: num("TRAINER_DAY_START", 7),
  dayEnd: num("TRAINER_DAY_END", 21),
  slotMin: num("TRAINER_SLOT_MIN", 60),
  minNoticeH: num("TRAINER_MIN_NOTICE_H", 3),
  cancelH: num("TRAINER_CANCEL_H", 12),
  maxBookings: num("TRAINER_MAX_BOOKINGS", 3),
  days: num("TRAINER_DAYS", 14)
});
const OFFSET = process.env.TRAINER_UTC_OFFSET || "+03:00"; // Москва, без перехода на летнее время
const TZ = process.env.TRAINER_TZ || "Europe/Moscow";
const H = 3_600_000;

export function trainerConfigured(): boolean {
  return Boolean(process.env.TRAINER_BOT_TOKEN && storeConfigured());
}

// ---------- Telegram ----------

async function tg<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined) body[k] = v;
  const res = await fetchRetry(`${TELEGRAM_API_BASE}/bot${process.env.TRAINER_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!data.ok) throw new Error(`Trainer bot ${method}: ${data.description ?? res.status}`);
  return data.result as T;
}

type Kb = { inline_keyboard: { text: string; callback_data: string }[][] };
const send = (chat: string | number, text: string, reply_markup?: unknown) =>
  tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", reply_markup, link_preview_options: { is_disabled: true } });
const edit = (chat: string | number, messageId: number, text: string, reply_markup?: Kb) =>
  tg("editMessageText", { chat_id: chat, message_id: messageId, text, parse_mode: "HTML", reply_markup }).catch((e) => {
    if (!String(e).includes("message is not modified")) throw e;
  });

const MENU = {
  keyboard: [[{ text: "📅 Записаться" }, { text: "🗓 Мои тренировки" }]],
  resize_keyboard: true,
  is_persistent: true
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const trainerChat = () => process.env.TRAINER_CHAT_ID || "";
const isTrainer = (chat: string) => trainerChat() !== "" && chat === trainerChat();

async function notifyTrainer(text: string, kb?: Kb): Promise<void> {
  if (!trainerChat()) return;
  await send(trainerChat(), text, kb).catch((e) => console.error("Trainer: notify trainer failed", e));
}

// ---------- Время ----------

/** «2026-12-23T18:00» в часовом поясе тренера → ms */
const localToMs = (local: string) => Date.parse(`${local}:00${OFFSET}`);
const fmt = (ms: number, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("ru-RU", { timeZone: TZ, ...opts }).format(ms);
const dayKey = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(ms);
const hm = (ms: number) => fmt(ms, { hour: "2-digit", minute: "2-digit" });
function dayLabel(ms: number): string {
  const wd = fmt(ms, { weekday: "short" });
  return `${wd.charAt(0).toUpperCase()}${wd.slice(1)} ${fmt(ms, { day: "2-digit", month: "2-digit" })}`;
}
const when = (ms: number, endMs?: number) => `${dayLabel(ms)}, ${hm(ms)}${endMs ? `–${hm(endMs)}` : ""}`;
const localStamp = (ms: number) => `${dayKey(ms)}T${hm(ms)}`;

// ---------- Данные ----------

interface Client {
  name: string;
  username?: string;
  since: string;
}
interface Booking {
  id: string;
  chat: string;
  name: string;
  start: number;
  end: number;
  eventId: string;
  status: "booked" | "cancelled";
  r24?: boolean;
  r2?: boolean;
  confirmed?: boolean;
  /** запись создана постоянным правилом */
  recId?: string;
}

/** Постоянная запись: каждую неделю в этот день и время. */
interface Rule {
  id: string;
  chat: string;
  name: string;
  weekday: number; // 0 = вс
  time: string; // «18:00»
  active: boolean;
  /** даты (YYYY-MM-DD), которые правило уже обработало — записало или сообщило, что занято */
  handled: string[];
}

const WEEKDAYS_DAT = ["воскресеньям", "понедельникам", "вторникам", "средам", "четвергам", "пятницам", "субботам"];
const ruleLabel = (r: Rule) => `по ${WEEKDAYS_DAT[r.weekday]} в ${r.time}`;
const weekdayOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

const K = {
  client: (c: string) => `tr:client:${c}`,
  clients: "tr:clients",
  state: (c: string) => `tr:state:${c}`,
  booking: (id: string) => `tr:b:${id}`,
  upcoming: "tr:upcoming",
  lock: (start: number) => `tr:lock:${start}`,
  rule: (id: string) => `tr:rec:${id}`,
  rules: "tr:recs",
  wait: (day: string) => `tr:wait:${day}`,
  waitSeen: (day: string) => `tr:waitseen:${day}`,
  waitDays: "tr:waitdays",
  broadcast: (chat: string) => `tr:bc:${chat}`
};

async function activeRules(): Promise<Rule[]> {
  const ids = await setMembers(K.rules);
  const all = await Promise.all(ids.map((id) => kvGet<Rule>(K.rule(id))));
  return all.filter((r): r is Rule => !!r && r.active);
}

async function bookingsUpcoming(): Promise<Booking[]> {
  const ids = await setMembers(K.upcoming);
  const all = await Promise.all(ids.map((id) => kvGet<Booking>(K.booking(id))));
  return all
    .filter((b): b is Booking => !!b && b.status === "booked")
    .sort((a, b) => a.start - b.start);
}

// ---------- Свободные окна ----------

/** Свободные слоты на ближайшие N дней: Map<день, начала слотов (ms)>. */
async function freeSlots(noticeH = cfg().minNoticeH): Promise<Map<string, number[]>> {
  const c = cfg();
  const now = Date.now();
  const firstDay = dayKey(now);
  const startMs = localToMs(`${firstDay}T00:00`);
  const endMs = startMs + (c.days + 1) * 24 * H;
  const busy: Interval[] = await busyIntervals(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  const out = new Map<string, number[]>();
  for (let d = 0; d < c.days; d++) {
    const day = dayKey(startMs + d * 24 * H + 12 * H);
    const list: number[] = [];
    for (let m = c.dayStart * 60; m + c.slotMin <= c.dayEnd * 60; m += c.slotMin) {
      const hh = String(Math.floor(m / 60)).padStart(2, "0");
      const mm = String(m % 60).padStart(2, "0");
      const s = localToMs(`${day}T${hh}:${mm}`);
      const e = s + c.slotMin * 60_000;
      if (s < now + noticeH * H) continue;
      if (busy.some((b) => b.start < e && b.end > s)) continue;
      list.push(s);
    }
    if (list.length) out.set(day, list);
  }
  return out;
}

// ---------- Экраны ----------

/** prefix — для записи тренером от имени клиента: «T<chat>|» перед данными кнопок. */
async function daysScreen(prefix = "", title = "📅 <b>Выбери день</b>"): Promise<{ text: string; kb: Kb }> {
  const slots = await freeSlots(prefix ? 0 : undefined);
  if (slots.size === 0) {
    return {
      text: "На ближайшие 2 недели свободного времени нет 😔 Можно встать в лист ожидания — напишу, как только что-то освободится.",
      kb: { inline_keyboard: prefix ? [] : [[{ text: "🔔 Лист ожидания", callback_data: "wl" }]] }
    };
  }
  const buttons = [...slots.entries()].map(([day, list]) => ({
    text: `${dayLabel(localToMs(`${day}T12:00`))} · ${list.length}`,
    callback_data: `${prefix}d:${day}`
  }));
  const rows: Kb["inline_keyboard"] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (!prefix) rows.push([{ text: "🔔 Нет удобного времени? Лист ожидания", callback_data: "wl" }]);
  return { text: `${title} (рядом — сколько свободных окон):`, kb: { inline_keyboard: rows } };
}

async function slotsScreen(day: string, prefix = ""): Promise<{ text: string; kb: Kb }> {
  const list = (await freeSlots(prefix ? 0 : undefined)).get(day) ?? [];
  const back = [{ text: "⬅️ Другой день", callback_data: `${prefix}days` }];
  if (list.length === 0) return { text: "На этот день окна уже заняли. Выбери другой.", kb: { inline_keyboard: [back] } };
  const buttons = list.map((s) => ({ text: hm(s), callback_data: `${prefix}s:${localStamp(s)}` }));
  const rows: Kb["inline_keyboard"] = [];
  for (let i = 0; i < buttons.length; i += 4) rows.push(buttons.slice(i, i + 4));
  rows.push(back);
  return { text: `🕐 <b>${dayLabel(localToMs(`${day}T12:00`))}</b> — выбери время (${cfg().slotMin} мин):`, kb: { inline_keyboard: rows } };
}

async function myScreen(chat: string): Promise<{ text: string; kb: Kb }> {
  const mine = (await bookingsUpcoming()).filter((b) => b.chat === chat && b.end > Date.now());
  const rules = (await activeRules()).filter((r) => r.chat === chat);
  const waits = (await setMembers(K.waitDays)).sort();
  const myWaits: string[] = [];
  for (const d of waits) if ((await setMembers(K.wait(d))).includes(chat)) myWaits.push(d);
  const extraRows: Kb["inline_keyboard"] = [
    ...rules.map((r) => [{ text: `⏹ Остановить «${ruleLabel(r)}»`, callback_data: `rs:${r.id}` }]),
    ...myWaits.map((d) => [{ text: `🔕 Убрать ожидание ${dayLabel(localToMs(`${d}T12:00`))}`, callback_data: `wx:${d}` }])
  ];
  const extra =
    (rules.length ? `\n\n🔁 <b>Постоянно:</b> ${rules.map(ruleLabel).join(", ")}` : "") +
    (myWaits.length ? `\n🔔 <b>Жду свободное время:</b> ${myWaits.map((d) => dayLabel(localToMs(`${d}T12:00`))).join(", ")}` : "");
  if (mine.length === 0) {
    return { text: `У тебя нет запланированных тренировок. Нажми «📅 Записаться».${extra}`, kb: { inline_keyboard: extraRows } };
  }
  const c = cfg();
  const lines = mine.map((b) => `• ${when(b.start, b.end)}${b.recId ? " 🔁" : ""}${b.confirmed ? " ✅" : ""}`);
  const rows = mine
    .filter((b) => b.start - Date.now() > c.cancelH * H)
    .map((b) => [{ text: `❌ Отменить ${dayLabel(b.start)} ${hm(b.start)}`, callback_data: `c:${b.id}` }]);
  const note =
    mine.length > rows.length ? `\n\n<i>Отменить в боте можно не позже чем за ${c.cancelH} ч — иначе напиши тренеру.</i>` : "";
  return { text: `🗓 <b>Твои тренировки</b>\n\n${lines.join("\n")}${extra}${note}`, kb: { inline_keyboard: [...rows, ...extraRows] } };
}

async function trainerSchedule(): Promise<{ text: string; kb: Kb }> {
  const list = (await bookingsUpcoming()).filter((b) => b.end > Date.now());
  const rules = await activeRules();
  const byDay = new Map<string, Booking[]>();
  for (const b of list) byDay.set(dayKey(b.start), [...(byDay.get(dayKey(b.start)) ?? []), b]);
  const parts = [...byDay.entries()].map(
    ([, bs]) =>
      `<b>${dayLabel(bs[0].start)}</b>\n` +
      bs.map((b) => `${hm(b.start)} — ${esc(b.name)}${b.recId ? " 🔁" : ""}${b.confirmed ? " ✅" : ""}`).join("\n")
  );
  let text = list.length ? `📋 <b>Записи</b> (✅ — подтвердил, 🔁 — постоянная)\n\n${parts.join("\n\n")}` : "Записей пока нет.";
  if (rules.length) {
    text += `\n\n🔁 <b>Постоянные записи</b>\n${rules.map((r) => `${esc(r.name)} — ${ruleLabel(r)}`).join("\n")}`;
  }
  const rows: Kb["inline_keyboard"] = list
    .slice(0, 40)
    .map((b) => [{ text: `❌ ${dayLabel(b.start)} ${hm(b.start)} — ${b.name}`, callback_data: `tx:${b.id}` }]);
  for (const r of rules) rows.push([{ text: `⏹ ${r.name}: ${ruleLabel(r)}`, callback_data: `rs:${r.id}` }]);
  if (rows.length) text += "\n\n<i>Кнопки ниже — отменить тренировку или остановить постоянную запись.</i>";
  return { text, kb: { inline_keyboard: rows } };
}

// ---------- Действия ----------

type CreateResult = { ok: true; b: Booking } | { ok: false; msg: string };

/** Создать запись: замок от двойной брони, проверка календаря, событие, сохранение. Без проверок правил. */
async function createBooking(chat: string, client: Client, start: number, opts: { byTrainer?: boolean; recId?: string }): Promise<CreateResult> {
  const end = start + cfg().slotMin * 60_000;
  if (!(await kvSetNX(K.lock(start), chat, 60))) return { ok: false, msg: "Это время прямо сейчас бронирует кто-то ещё. Выбери другое." };
  try {
    const busy = await busyIntervals(new Date(start).toISOString(), new Date(end).toISOString());
    if (busy.some((b) => b.start < end && b.end > start)) return { ok: false, msg: "Упс, это время уже занято. Выбери другое." };
    const id = randomBytes(6).toString("hex");
    const how = opts.recId ? "Постоянная запись (бот)" : opts.byTrainer ? "Записал тренер через бота" : "Записано через бота";
    const ev = await createEvent({
      summary: `Тренировка — ${client.name}${opts.recId ? " 🔁" : ""}`,
      description: `${how}.\nКлиент: ${client.name}${client.username ? ` (@${client.username})` : ""}\nTelegram id: ${chat}`,
      startISO: new Date(start).toISOString(),
      endISO: new Date(end).toISOString(),
      bookingId: id
    });
    const b: Booking = { id, chat, name: client.name, start, end, eventId: ev.id, status: "booked", recId: opts.recId };
    if (start - Date.now() <= 24 * H) b.r24 = true; // меньше чем за сутки — суточное напоминание не нужно
    await kvSet(K.booking(id), b);
    await setAdd(K.upcoming, id);
    await setRemove(K.wait(dayKey(start)), chat).catch(() => {});
    return { ok: true, b };
  } finally {
    await kvDel(K.lock(start)).catch(() => {});
  }
}

const repeatButton = (prefix: string, b: Booking): Kb => ({
  inline_keyboard: [[{ text: `🔁 Повторять по ${WEEKDAYS_DAT[weekdayOf(dayKey(b.start))]} в ${hm(b.start)}`, callback_data: `${prefix}rp:${b.id}` }]]
});

/** byTrainer — тренер записывает клиента сам: без ограничений «за 3 ч» и «не больше 3 записей». */
async function book(chat: string, local: string, byTrainer = false, prefix = ""): Promise<{ text: string; kb?: Kb }> {
  const c = cfg();
  const client = await kvGet<Client>(K.client(chat));
  if (!client) return { text: byTrainer ? "Этот клиент ещё не писал боту." : "Сначала представься: отправь /start." };
  const start = localToMs(local);
  if (!Number.isFinite(start)) return { text: "Не понял время, попробуй ещё раз." };
  if (start < Date.now() + (byTrainer ? 0 : c.minNoticeH) * H) {
    return { text: byTrainer ? "Это время уже прошло." : `Записаться можно не позже чем за ${c.minNoticeH} ч. Выбери другое время.` };
  }
  const mine = (await bookingsUpcoming()).filter((b) => b.chat === chat && b.end > Date.now() && !b.recId);
  if (!byTrainer && mine.length >= c.maxBookings) {
    return { text: `У тебя уже ${mine.length} записи вперёд — это максимум. Новую можно будет сделать после ближайшей тренировки.` };
  }
  const r = await createBooking(chat, client, start, { byTrainer });
  if (!r.ok) return { text: r.msg };
  const { b } = r;
  if (byTrainer) {
    await send(
      chat,
      `📅 Тренер записал тебя на тренировку: <b>${when(b.start, b.end)}</b>.\nНапомню за сутки и за 2 часа. Все записи — «🗓 Мои тренировки».`,
      MENU
    ).catch((e) => console.error("Trainer: notify client failed", e));
    return {
      text: `✅ Записал <b>${esc(client.name)}</b> на ${when(b.start, b.end)}. Клиенту отправил уведомление, событие — в календаре.`,
      kb: repeatButton(prefix, b)
    };
  }
  await notifyTrainer(`🆕 Новая запись: <b>${esc(client.name)}</b> — ${when(b.start, b.end)}`);
  return {
    text: `✅ <b>Записал!</b>\n${when(b.start, b.end)}\n\nНапомню за сутки и за 2 часа. Все записи — «🗓 Мои тренировки».\nХодишь в это время регулярно? Сделай запись постоянной 👇`,
    kb: repeatButton(prefix, b)
  };
}

/** Сделать запись постоянной: каждую неделю в тот же день и время. */
async function makeRecurring(target: string, bookingId: string, byTrainer: boolean): Promise<string> {
  const b = await kvGet<Booking>(K.booking(bookingId));
  if (!b || b.chat !== target) return "Запись не найдена.";
  const day = dayKey(b.start);
  const weekday = weekdayOf(day);
  const time = hm(b.start);
  let rule = (await activeRules()).find((r) => r.chat === target && r.weekday === weekday && r.time === time);
  if (!rule) {
    rule = { id: randomBytes(6).toString("hex"), chat: target, name: b.name, weekday, time, active: true, handled: [day] };
    await setAdd(K.rules, rule.id);
  } else if (!rule.handled.includes(day)) rule.handled.push(day);
  await kvSet(K.rule(rule.id), rule);
  b.recId = rule.id;
  await kvSet(K.booking(b.id), b);
  void runTick().catch((e) => console.error("Trainer: tick after rule failed", e));
  const label = ruleLabel(rule);
  if (byTrainer) {
    await send(target, `🔁 Тренер сделал твою запись постоянной: <b>${label}</b>. Буду записывать на 2 недели вперёд и напоминать как обычно.`).catch(() => {});
  } else {
    await notifyTrainer(`🔁 Постоянная запись: <b>${esc(b.name)}</b> — ${label}`);
  }
  return `🔁 Готово: <b>${label}</b>.\nБот сам записывает на 2 недели вперёд. Если время занято — предупредит. Остановить — в «🗓 Мои тренировки»${byTrainer ? " у клиента или в /schedule" : ""}.`;
}

async function stopRule(chat: string, ruleId: string): Promise<string> {
  const r = await kvGet<Rule>(K.rule(ruleId));
  if (!r || !r.active) return "Эта постоянная запись уже остановлена.";
  const trainer = isTrainer(chat);
  if (r.chat !== chat && !trainer) return "Эта постоянная запись не твоя.";
  r.active = false;
  await kvSet(K.rule(ruleId), r, 30 * 86_400);
  await setRemove(K.rules, ruleId);
  if (trainer && r.chat !== chat) {
    await send(r.chat, `⏹ Тренер остановил постоянную запись «${ruleLabel(r)}». Уже созданные тренировки остались.`).catch(() => {});
  } else if (!trainer) {
    await notifyTrainer(`⏹ Постоянная запись остановлена: <b>${esc(r.name)}</b> — ${ruleLabel(r)}`);
  }
  return `⏹ Постоянная запись «${ruleLabel(r)}» остановлена. Уже созданные тренировки остались — их можно отменить по отдельности.`;
}

/** Тренер отменяет запись клиента из бота. */
async function cancelByTrainer(id: string): Promise<string> {
  const b = await kvGet<Booking>(K.booking(id));
  if (!b || b.status !== "booked") return "Эта запись уже отменена.";
  await deleteEvent(b.eventId).catch((e) => console.error("Trainer: delete event failed", e));
  b.status = "cancelled";
  await kvSet(K.booking(id), b, 30 * 86_400);
  await setRemove(K.upcoming, id);
  await send(b.chat, `⚠️ Тренер отменил тренировку <b>${when(b.start, b.end)}</b>. Выбери другое время 👇`, {
    inline_keyboard: [[{ text: "📅 Записаться", callback_data: "days" }]]
  }).catch(() => {});
  void runTick().catch(() => {});
  return `Отменил тренировку ${esc(b.name)} — ${when(b.start, b.end)}. Клиенту отправил уведомление.`;
}

async function cancel(chat: string, id: string, byTrainerCalendar = false): Promise<string> {
  const b = await kvGet<Booking>(K.booking(id));
  if (!b || b.status !== "booked" || (b.chat !== chat && !byTrainerCalendar)) return "Эта запись уже отменена.";
  if (!byTrainerCalendar && b.start - Date.now() <= cfg().cancelH * H) {
    return `До тренировки меньше ${cfg().cancelH} ч — отменить через бота уже нельзя. Напиши тренеру.`;
  }
  if (!byTrainerCalendar) await deleteEvent(b.eventId).catch((e) => console.error("Trainer: delete event failed", e));
  b.status = "cancelled";
  await kvSet(K.booking(id), b, 30 * 86_400);
  await setRemove(K.upcoming, id);
  if (!byTrainerCalendar) {
    await notifyTrainer(`❌ Отмена: <b>${esc(b.name)}</b> — ${when(b.start, b.end)}`);
    void runTick().catch(() => {});
  }
  return `Отменил тренировку ${when(b.start, b.end)}.`;
}

// ---------- Обработка апдейтов ----------

interface Update {
  message?: { chat: { id: number }; from?: { username?: string; first_name?: string }; text?: string };
  callback_query?: { id: string; data?: string; from?: { username?: string }; message?: { chat: { id: number }; message_id: number } };
}

async function onMessage(m: NonNullable<Update["message"]>): Promise<void> {
  const chat = String(m.chat.id);
  const text = (m.text ?? "").trim();
  if (!text) return;
  const cmd = text.split(/\s+/)[0].toLowerCase().split("@")[0];

  if (cmd === "/myid") return void send(chat, `Твой chat id: <code>${chat}</code>`);

  if (isTrainer(chat) && (cmd === "/schedule" || cmd === "/start")) {
    const sc = await trainerSchedule();
    if (cmd === "/start") {
      await send(
        chat,
        "Ты тренер в этом боте 👋 Сюда приходят записи и отмены.\n/add — записать клиента\n/schedule — записи (с кнопками отмены)\n/broadcast текст — сообщение всем клиентам",
        MENU
      );
    }
    return void send(chat, sc.text, sc.kb);
  }
  if (isTrainer(chat) && cmd === "/broadcast") {
    const body = text.replace(/^\/broadcast(@\S+)?/i, "").trim();
    if (!body) {
      return void send(chat, "Напиши текст сразу после команды, например:\n<code>/broadcast Друзья, 1–3 января я в отпуске, тренировок не будет.</code>");
    }
    const n = (await setMembers(K.clients)).filter((c) => c !== chat).length;
    await kvSet(K.broadcast(chat), body, 3600);
    return void send(chat, `📢 Отправить это сообщение <b>${n}</b> клиентам?\n\n${esc(body)}`, {
      inline_keyboard: [[{ text: "✅ Отправить", callback_data: "bc:go" }, { text: "Отмена", callback_data: "bc:no" }]]
    });
  }
  if (isTrainer(chat) && cmd === "/add") {
    const ids = await setMembers(K.clients);
    const cs = (await Promise.all(ids.map(async (id) => [id, await kvGet<Client>(K.client(id))] as const)))
      .filter((x): x is readonly [string, Client] => !!x[1])
      .sort((a, b) => a[1].name.localeCompare(b[1].name, "ru"));
    if (cs.length === 0) {
      return void send(chat, "Клиентов пока нет. Клиент должен сначала написать боту /start — тогда его можно будет записать.");
    }
    const rows = cs.map(([id, c]) => [{ text: c.name, callback_data: `T${id}|days` }]);
    return void send(chat, "👤 <b>Кого записать?</b>", { inline_keyboard: rows });
  }
  if (isTrainer(chat) && cmd === "/clients") {
    const ids = await setMembers(K.clients);
    const cs = await Promise.all(ids.map(async (id) => [id, await kvGet<Client>(K.client(id))] as const));
    const lines = cs.filter(([, c]) => c).map(([, c]) => `• ${esc(c!.name)}${c!.username ? ` @${c!.username}` : ""}`);
    return void send(chat, lines.length ? `👥 <b>Клиенты</b> (${lines.length})\n\n${lines.join("\n")}` : "Клиентов пока нет.");
  }

  const client = await kvGet<Client>(K.client(chat));
  const state = await kvGet<string>(K.state(chat));

  if (!client || cmd === "/name") {
    if (state === "name" && !text.startsWith("/")) {
      const name = text.replace(/\s+/g, " ").slice(0, 60);
      const isNew = !client;
      await kvSet(K.client(chat), { name, username: m.from?.username, since: client?.since ?? new Date().toISOString() });
      await setAdd(K.clients, chat);
      await kvDel(K.state(chat));
      if (isNew) await notifyTrainer(`👋 Новый клиент: <b>${esc(name)}</b>${m.from?.username ? ` (@${m.from.username})` : ""}`);
      return void send(chat, `Приятно познакомиться, ${esc(name)}! Выбирай время 👇`, MENU);
    }
    await kvSet(K.state(chat), "name", 3600);
    return void send(
      chat,
      cmd === "/name" ? "Как тебя записывать? Напиши имя и фамилию." : "Привет! Я записываю на тренировки 💪\n\nКак тебя зовут? Напиши имя и фамилию.",
      { remove_keyboard: true }
    );
  }

  if (cmd === "/book" || text === "📅 Записаться") {
    const s = await daysScreen();
    return void send(chat, s.text, s.kb);
  }
  if (cmd === "/my" || text === "🗓 Мои тренировки") {
    const s = await myScreen(chat);
    return void send(chat, s.text, s.kb);
  }
  return void send(chat, "Выбери действие в меню 👇", MENU);
}

async function onCallback(q: NonNullable<Update["callback_query"]>): Promise<void> {
  const chat = String(q.message?.chat.id ?? "");
  const mid = q.message?.message_id;
  let data = q.data ?? "";
  let toast: string | undefined;
  try {
    if (!chat || !mid) return;
    // Тренер записывает клиента: «T<chat клиента>|<обычные данные кнопки>»
    let target = chat;
    let prefix = "";
    let targetName = "";
    if (data.startsWith("T") && data.includes("|")) {
      if (!isTrainer(chat)) return;
      const i = data.indexOf("|");
      target = data.slice(1, i);
      prefix = data.slice(0, i + 1);
      data = data.slice(i + 1);
      targetName = (await kvGet<Client>(K.client(target)))?.name ?? "клиента";
    }
    const [kind, arg] = [data.split(":")[0], data.slice(data.indexOf(":") + 1)];
    if (data === "days") {
      const s = await daysScreen(prefix, prefix ? `👤 <b>${esc(targetName)}</b> — выбери день` : undefined);
      await edit(chat, mid, s.text, s.kb);
    } else if (kind === "d") {
      const s = await slotsScreen(arg, prefix);
      await edit(chat, mid, (prefix ? `👤 <b>${esc(targetName)}</b>\n` : "") + s.text, s.kb);
    } else if (kind === "s") {
      const ms = localToMs(arg);
      const who = prefix ? `<b>${esc(targetName)}</b>` : "тебя";
      await edit(chat, mid, `Записать ${who} на <b>${when(ms, ms + cfg().slotMin * 60_000)}</b>?`, {
        inline_keyboard: [
          [{ text: "✅ Да, записать", callback_data: `${prefix}ok:${arg}` }],
          [{ text: "⬅️ Назад", callback_data: `${prefix}d:${arg.slice(0, 10)}` }]
        ]
      });
    } else if (kind === "ok") {
      await edit(chat, mid, "⏳ Записываю…");
      const r = await book(target, arg, prefix !== "", prefix);
      await edit(chat, mid, r.text, r.kb);
    } else if (kind === "rp") {
      await edit(chat, mid, await makeRecurring(target, arg, prefix !== ""));
    } else if (kind === "rs") {
      await edit(chat, mid, await stopRule(chat, arg));
    } else if (kind === "tx" && isTrainer(chat)) {
      const b = await kvGet<Booking>(K.booking(arg));
      if (!b || b.status !== "booked") {
        await edit(chat, mid, "Эта запись уже отменена.");
      } else {
        await edit(chat, mid, `Отменить тренировку <b>${esc(b.name)}</b> — ${when(b.start, b.end)}? Клиенту придёт уведомление.`, {
          inline_keyboard: [[{ text: "Да, отменить", callback_data: `txx:${arg}` }, { text: "Нет", callback_data: "sched" }]]
        });
      }
    } else if (kind === "txx" && isTrainer(chat)) {
      await edit(chat, mid, await cancelByTrainer(arg));
    } else if (data === "sched" && isTrainer(chat)) {
      const sc = await trainerSchedule();
      await edit(chat, mid, sc.text, sc.kb);
    } else if (data === "wl") {
      const days = Array.from({ length: cfg().days }, (_, i) => dayKey(Date.now() + i * 24 * H));
      const waiting = new Set<string>();
      for (const d of days) if ((await setMembers(K.wait(d))).includes(chat)) waiting.add(d);
      const btns = days.map((d) => ({
        text: `${waiting.has(d) ? "🔔 " : ""}${dayLabel(localToMs(`${d}T12:00`))}`,
        callback_data: `w:${d}`
      }));
      const rows: Kb["inline_keyboard"] = [];
      for (let i = 0; i < btns.length; i += 3) rows.push(btns.slice(i, i + 3));
      rows.push([{ text: "⬅️ Назад", callback_data: "days" }]);
      await edit(chat, mid, "🔔 <b>Лист ожидания</b>\nВыбери день — как только на него освободится время, я сразу напишу.", { inline_keyboard: rows });
    } else if (kind === "w") {
      await setAdd(K.wait(arg), chat);
      await setAdd(K.waitDays, arg);
      if ((await kvGet(K.waitSeen(arg))) === null) {
        const cur = ((await freeSlots()).get(arg) ?? []).map(localStamp);
        await kvSet(K.waitSeen(arg), cur, 16 * 86_400);
      }
      await edit(chat, mid, `🔔 Готово! Как только на <b>${dayLabel(localToMs(`${arg}T12:00`))}</b> освободится время — напишу.`, {
        inline_keyboard: [[{ text: "Ещё день", callback_data: "wl" }, { text: "📅 К записи", callback_data: "days" }]]
      });
    } else if (kind === "wx") {
      await setRemove(K.wait(arg), chat);
      const s2 = await myScreen(chat);
      await edit(chat, mid, s2.text, s2.kb);
    } else if (data === "bc:no") {
      await kvDel(K.broadcast(chat));
      await edit(chat, mid, "Рассылка отменена.");
    } else if (data === "bc:go" && isTrainer(chat)) {
      const body = await kvGet<string>(K.broadcast(chat));
      if (!body) {
        await edit(chat, mid, "Текст рассылки устарел — отправь /broadcast ещё раз.");
      } else {
        await kvDel(K.broadcast(chat));
        await edit(chat, mid, "📢 Отправляю…");
        let ok = 0;
        let fail = 0;
        for (const c of await setMembers(K.clients)) {
          if (c === chat) continue;
          try {
            await send(c, `📢 <b>Сообщение от тренера</b>\n\n${esc(body)}`);
            ok++;
          } catch {
            fail++;
          }
          await new Promise((r) => setTimeout(r, 60));
        }
        await edit(chat, mid, `📢 Отправлено: ${ok}${fail ? `, не доставлено: ${fail} (клиент заблокировал бота)` : ""}.\n\n${esc(body)}`);
      }
    } else if (kind === "c") {
      const b = await kvGet<Booking>(K.booking(arg));
      if (!b || b.status !== "booked") {
        await edit(chat, mid, "Эта запись уже отменена.");
      } else {
        await edit(chat, mid, `Точно отменить тренировку <b>${when(b.start, b.end)}</b>?`, {
          inline_keyboard: [[{ text: "Да, отменить", callback_data: `cx:${arg}` }, { text: "Нет", callback_data: "my" }]]
        });
      }
    } else if (kind === "cx") {
      await edit(chat, mid, await cancel(chat, arg));
    } else if (data === "my") {
      const s = await myScreen(chat);
      await edit(chat, mid, s.text, s.kb);
    } else if (kind === "y") {
      const b = await kvGet<Booking>(K.booking(arg));
      if (b && b.status === "booked" && b.chat === chat) {
        b.confirmed = true;
        await kvSet(K.booking(arg), b);
        toast = "Отлично, ждём! 💪";
        await tg("editMessageReplyMarkup", { chat_id: chat, message_id: mid, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        await notifyTrainer(`✅ Подтверждение: <b>${esc(b.name)}</b> придёт — ${when(b.start, b.end)}`);
      }
    }
  } catch (err) {
    console.error("Trainer: callback failed", err);
    toast = "Что-то пошло не так, попробуй ещё раз.";
  } finally {
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: toast }).catch(() => {});
  }
}

// ---------- Напоминания и синхронизация с календарём ----------

/** Постоянные записи: создать брони на горизонт записи (14 дней). */
async function materializeRules(stats: Record<string, number>): Promise<void> {
  const rules = await activeRules();
  if (rules.length === 0) return;
  const now = Date.now();
  const upcoming = await bookingsUpcoming();
  for (const r of rules) {
    let changed = false;
    for (let d = 0; d < cfg().days; d++) {
      const day = dayKey(now + d * 24 * H);
      if (weekdayOf(day) !== r.weekday || r.handled.includes(day)) continue;
      const start = localToMs(`${day}T${r.time}`);
      if (start < now + H) continue;
      r.handled.push(day);
      changed = true;
      if (upcoming.some((b) => b.chat === r.chat && b.start === start)) continue;
      const client = await kvGet<Client>(K.client(r.chat));
      if (!client) continue;
      const res = await createBooking(r.chat, client, start, { recId: r.id });
      if (res.ok) {
        stats.recurringBooked = (stats.recurringBooked ?? 0) + 1;
        await send(r.chat, `🔁 Записал тебя по постоянной записи: <b>${when(res.b.start, res.b.end)}</b>.`).catch(() => {});
      } else {
        stats.recurringBusy = (stats.recurringBusy ?? 0) + 1;
        await send(
          r.chat,
          `🔁 По постоянной записи на <b>${when(start)}</b> время занято — выбери другое 👇`,
          { inline_keyboard: [[{ text: "📅 Записаться", callback_data: "days" }]] }
        ).catch(() => {});
        await notifyTrainer(`🔁 Не получилось записать <b>${esc(r.name)}</b> по постоянной записи на ${when(start)} — время занято.`);
      }
    }
    if (changed) {
      r.handled = r.handled.filter((x) => x >= dayKey(now - 7 * 24 * H)).slice(-40);
      await kvSet(K.rule(r.id), r);
    }
  }
}

/** Лист ожидания: если на день появилось новое свободное окно — написать ждущим. */
async function checkWaitlist(stats: Record<string, number>): Promise<void> {
  const days = await setMembers(K.waitDays);
  if (days.length === 0) return;
  const today = dayKey(Date.now());
  const slots = await freeSlots();
  for (const day of days) {
    if (day < today) {
      await setRemove(K.waitDays, day);
      await kvDel(K.wait(day));
      await kvDel(K.waitSeen(day));
      continue;
    }
    const waiters = await setMembers(K.wait(day));
    if (waiters.length === 0) {
      await setRemove(K.waitDays, day);
      await kvDel(K.waitSeen(day));
      continue;
    }
    const cur = (slots.get(day) ?? []).map(localStamp);
    const seen = new Set((await kvGet<string[]>(K.waitSeen(day))) ?? []);
    const fresh = cur.filter((x) => !seen.has(x));
    await kvSet(K.waitSeen(day), cur, 16 * 86_400);
    if (fresh.length === 0) continue;
    const kb: Kb = { inline_keyboard: [fresh.slice(0, 8).map((st) => ({ text: st.slice(11), callback_data: `s:${st}` }))] };
    for (const c of waiters) {
      await send(c, `🔔 Освободилось время на <b>${dayLabel(localToMs(`${day}T12:00`))}</b> — успей записаться:`, kb).catch(() => {});
      stats.waitlistNotified = (stats.waitlistNotified ?? 0) + 1;
    }
  }
}

async function cronTick(): Promise<Record<string, number>> {
  const stats: Record<string, number> = { reminders24: 0, reminders2: 0, cancelledInCalendar: 0, moved: 0, finished: 0 };
  try {
    await materializeRules(stats);
  } catch (err) {
    console.error("Trainer: recurring failed", err);
  }
  const now = Date.now();
  for (const b of await bookingsUpcoming()) {
    try {
      if (b.end < now - H) {
        await setRemove(K.upcoming, b.id);
        await kvSet(K.booking(b.id), b, 30 * 86_400);
        stats.finished++;
        continue;
      }
      if (b.start < now) continue;

      // Тренер удалил или перенёс событие в Google Calendar
      const ev = await getEvent(b.eventId);
      if (!ev) {
        await cancel(b.chat, b.id, true);
        await send(
          b.chat,
          `⚠️ Тренер отменил тренировку <b>${when(b.start, b.end)}</b>. Выбери другое время 👇`,
          { inline_keyboard: [[{ text: "📅 Записаться", callback_data: "days" }]] }
        );
        stats.cancelledInCalendar++;
        continue;
      }
      const evStart = ev.start?.dateTime ? Date.parse(ev.start.dateTime) : b.start;
      const evEnd = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : b.end;
      if (evStart !== b.start || evEnd !== b.end) {
        const old = when(b.start, b.end);
        Object.assign(b, { start: evStart, end: evEnd, r24: false, r2: false, confirmed: false });
        await kvSet(K.booking(b.id), b);
        await send(b.chat, `🔁 Тренер перенёс тренировку: было ${old}, теперь <b>${when(b.start, b.end)}</b>.`);
        stats.moved++;
      }

      const left = b.start - now;
      if (!b.r24 && left <= 24 * H && left > 3 * H) {
        const rows: Kb["inline_keyboard"] = [[{ text: "👍 Буду", callback_data: `y:${b.id}` }]];
        if (left > cfg().cancelH * H) rows[0].push({ text: "❌ Отменить", callback_data: `c:${b.id}` });
        const word = dayKey(b.start) === dayKey(now) ? "сегодня" : "завтра";
        await send(b.chat, `⏰ Напоминаю: ${word} тренировка — <b>${when(b.start, b.end)}</b>.`, { inline_keyboard: rows });
        b.r24 = true;
        await kvSet(K.booking(b.id), b);
        stats.reminders24++;
      } else if (!b.r2 && left <= 2 * H) {
        await send(b.chat, `⏰ Через ${left > 90 * 60_000 ? "2 часа" : "час"} тренировка — <b>${hm(b.start)}</b>. До встречи! 💪`);
        b.r2 = true;
        b.r24 = true;
        await kvSet(K.booking(b.id), b);
        stats.reminders2++;
      }
    } catch (err) {
      console.error("Trainer cron: booking", b.id, err);
    }
  }
  try {
    await checkWaitlist(stats);
  } catch (err) {
    console.error("Trainer: waitlist failed", err);
  }
  return stats;
}

/** Один проход за раз: push от Google может прийти пачкой, а напоминания не должны задвоиться. */
let ticking: Promise<Record<string, number>> | null = null;
let tickAgain = false;
async function runTick(): Promise<Record<string, number>> {
  if (ticking) {
    tickAgain = true;
    return ticking;
  }
  ticking = (async () => {
    let stats: Record<string, number> = {};
    do {
      tickAgain = false;
      stats = await cronTick();
    } while (tickAgain);
    return stats;
  })().finally(() => {
    ticking = null;
  });
  return ticking;
}

// ---------- Push-уведомления Google Calendar ----------

const WATCH_KEY = "tr:watch";
const WATCH_TTL = 7 * 24 * 3600;
const pushToken = () =>
  createHash("sha256").update(`trainer-gcal:${process.env.TRAINER_BOT_TOKEN || ""}`).digest("hex").slice(0, 40);

/** Подписаться на изменения календаря или продлить подписку, если до конца меньше суток. */
async function ensureWatch(): Promise<string> {
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) return "no public url";
  const cur = await kvGet<WatchChannel>(WATCH_KEY);
  if (cur && cur.expiration - Date.now() > 24 * H) return "ok";
  const ch = await watchEvents(
    `trainer-${randomBytes(8).toString("hex")}`,
    `${base.replace(/\/$/, "")}/trainer/gcal-push`,
    pushToken(),
    WATCH_TTL
  );
  await kvSet(WATCH_KEY, ch);
  if (cur) await stopChannel(cur).catch(() => {});
  console.error(`Trainer: calendar push channel until ${new Date(ch.expiration).toISOString()}`);
  return "renewed";
}

// ---------- Регистрация ----------

function webhookSecret(): string {
  return createHash("sha256")
    .update(`trainer-webhook:${process.env.TRAINER_BOT_TOKEN || ""}`)
    .digest("hex")
    .slice(0, 48);
}

export function registerTrainerBot(app: express.Express): void {
  app.post("/trainer/webhook", async (req, res) => {
    if (!trainerConfigured() || req.get("X-Telegram-Bot-Api-Secret-Token") !== webhookSecret()) {
      res.sendStatus(401);
      return;
    }
    res.sendStatus(200);
    const u = req.body as Update;
    try {
      if (!gcalConfigured()) {
        const chat = u.message?.chat.id ?? u.callback_query?.message?.chat.id;
        if (chat) await send(chat, "Запись временно недоступна: календарь тренера ещё не подключён.");
        return;
      }
      if (u.callback_query) await onCallback(u.callback_query);
      else if (u.message) await onMessage(u.message);
    } catch (err) {
      console.error("Trainer: update failed", err);
      const chat = u.message?.chat.id;
      if (chat) await send(chat, "Что-то пошло не так 😕 Попробуй ещё раз через минуту.").catch(() => {});
    }
  });

  // Google сообщает об изменении календаря — сразу сверяемся (переносы и отмены приходят клиенту за секунды)
  app.post("/trainer/gcal-push", (req, res) => {
    if (!trainerConfigured() || !gcalConfigured() || req.get("X-Goog-Channel-Token") !== pushToken()) {
      res.sendStatus(404);
      return;
    }
    res.sendStatus(200);
    if (req.get("X-Goog-Resource-State") === "sync") return;
    void runTick().catch((e) => console.error("Trainer: push tick failed", e));
  });

  app.get("/trainer/cron", async (req, res) => {
    const secret = process.env.MORNING_SECRET;
    if (!secret || req.query.key !== secret || !trainerConfigured() || !gcalConfigured()) {
      res.sendStatus(404);
      return;
    }
    try {
      const watch = await ensureWatch().catch((e) => {
        console.error("Trainer: watch failed", e);
        return "error";
      });
      res.json({ ok: true, watch, ...(await runTick()) });
    } catch (err) {
      console.error("Trainer cron failed", err);
      res.status(500).json({ ok: false });
    }
  });
}

export async function setupTrainerWebhook(): Promise<void> {
  if (!trainerConfigured()) return;
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) return;
  const url = `${base.replace(/\/$/, "")}/trainer/webhook`;
  try {
    await tg("setWebhook", { url, secret_token: webhookSecret(), allowed_updates: ["message", "callback_query"] });
    await tg("setMyCommands", {
      commands: [
        { command: "book", description: "Записаться на тренировку" },
        { command: "my", description: "Мои тренировки" },
        { command: "name", description: "Изменить имя" }
      ]
    });
    if (trainerChat()) {
      await tg("setMyCommands", {
        scope: { type: "chat", chat_id: Number(trainerChat()) },
        commands: [
          { command: "add", description: "Записать клиента" },
          { command: "broadcast", description: "Сообщение всем клиентам" },
          { command: "schedule", description: "Ближайшие записи" },
          { command: "clients", description: "Клиенты" },
          { command: "book", description: "Записаться (как клиент)" }
        ]
      });
    }
    if (gcalConfigured()) await ensureWatch().catch((e) => console.error("Trainer: watch failed", e));
    console.error(`Trainer: webhook set to ${url}; calendar ${gcalConfigured() ? "connected as " + serviceAccountEmail() : "NOT configured"}`);
  } catch (err) {
    console.error("Trainer: failed to set webhook:", err);
  }
}
