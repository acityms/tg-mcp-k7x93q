import { kvGet, kvSet, setAdd, setMembers, storeConfigured } from "./store.js";
import {
  addDays,
  daysToRace,
  isTrainingDay,
  moscowDate,
  moscowMidnightISO,
  planTitle,
  shortDay,
  weekStart
} from "./plan.js";
import { getWhoopRange, isConnected, whoopConfigured, zoneOf, ZONE_EMOJI } from "./whoop.js";
import { isStrengthDay, setAwaiting, weightsPrompt } from "./weights.js";

/**
 * Дневник тренировок и недельная сводка.
 *
 * Redis:
 *   hyrox:chats                 — все чаты, которые пользовались ботом (для недельной сводки)
 *   hyrox:log:<chat>:<date>     — отметка за день { status, rpe?, note?, at }
 *   hyrox:pr:<chat>             — личные рекорды { "<название>": [{ value, date }] }
 */

export type InlineKeyboard = { inline_keyboard: { text: string; callback_data: string }[][] };
export interface Reply {
  text: string;
  reply_markup?: InlineKeyboard;
}

export interface LogEntry {
  status: "done" | "skipped";
  rpe?: number;
  note?: string;
  at: string;
}

type Records = Record<string, { value: string; date: string }[]>;

const CHATS_KEY = "hyrox:chats";
const logKey = (chat: string, date: string) => `hyrox:log:${chat}:${date}`;
const prKey = (chat: string) => `hyrox:pr:${chat}`;

const NO_STORE = "Дневник пока не настроен на сервере (нужен Upstash Redis).";

export function diaryEnabled(): boolean {
  return storeConfigured();
}

export async function rememberChat(chatId: string): Promise<void> {
  if (!storeConfigured()) return;
  try {
    await setAdd(CHATS_KEY, chatId);
  } catch (err) {
    console.error("Hyrox: rememberChat failed", err);
  }
}

export async function knownChats(): Promise<string[]> {
  return setMembers(CHATS_KEY);
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function getEntry(chat: string, date: string): Promise<LogEntry | null> {
  return kvGet<LogEntry>(logKey(chat, date));
}

async function saveEntry(chat: string, date: string, patch: Partial<LogEntry> & { status: LogEntry["status"] }) {
  const prev = await getEntry(chat, date);
  const base = prev && prev.status === patch.status ? prev : {};
  const entry: LogEntry = { ...base, ...patch, at: new Date().toISOString() };
  if (patch.status === "skipped") delete entry.rpe;
  await kvSet(logKey(chat, date), entry);
  return entry;
}

// ---------- Кнопки ----------

/** Кнопки «Сделал / Пропустил» под тренировкой дня, если день ещё не отмечен. */
export async function markButtons(chat: string, date: string): Promise<InlineKeyboard | undefined> {
  if (!storeConfigured() || !isTrainingDay(date)) return undefined;
  try {
    if (await getEntry(chat, date)) return undefined;
  } catch {
    return undefined;
  }
  return {
    inline_keyboard: [
      [
        { text: "✅ Сделал", callback_data: `d:${date}` },
        { text: "⏭ Пропустил", callback_data: `s:${date}` }
      ]
    ]
  };
}

function rpeButtons(date: string): InlineKeyboard {
  const row = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ text: String(from + i), callback_data: `r:${date}:${from + i}` }));
  return { inline_keyboard: [row(5, 7), row(8, 10), [{ text: "Без оценки", callback_data: `r:${date}:0` }]] };
}

export interface CallbackResult {
  toast: string;
  /** новая клавиатура для сообщения; null — убрать кнопки */
  markup: InlineKeyboard | null;
  /** отдельное сообщение вдогонку (например, просьба вписать веса) */
  followUp?: string;
}

/** Обработка нажатия inline-кнопки. */
export async function handleCallback(chat: string, data: string): Promise<CallbackResult | null> {
  if (!storeConfigured()) return { toast: NO_STORE, markup: null };
  const [kind, date, val] = data.split(":");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (kind === "d") {
    await saveEntry(chat, date, { status: "done" });
    return { toast: "✅ Записал! Насколько было тяжело (RPE)?", markup: rpeButtons(date) };
  }
  if (kind === "s") {
    await saveEntry(chat, date, { status: "skipped" });
    return { toast: "⏭ Отметил пропуск. Причину можно дописать: /skip причина", markup: null };
  }
  if (kind === "r") {
    const rpe = Number(val);
    await saveEntry(chat, date, rpe >= 1 && rpe <= 10 ? { status: "done", rpe } : { status: "done" });
    const res: CallbackResult = { toast: rpe ? `Записал RPE ${rpe} 💪` : "Записал 💪", markup: null };
    if (isStrengthDay(date)) {
      await setAwaiting(chat, date);
      res.followUp = weightsPrompt(date);
    }
    return res;
  }
  return null;
}

// ---------- Команды ----------

/** /done [вчера] [RPE] [заметка]  ·  /skip [вчера] [причина] */
export async function cmdMark(chat: string, args: string, status: LogEntry["status"]): Promise<Reply> {
  if (!storeConfigured()) return { text: NO_STORE };
  let rest = args.trim();
  let date = moscowDate(0);
  const y = rest.match(/^(вчера|yesterday)(?=\s|$)\s*/i);
  if (y) {
    date = moscowDate(-1);
    rest = rest.slice(y[0].length);
  }
  let rpe: number | undefined;
  if (status === "done") {
    const m = rest.match(/^(?:rpe\s*)?(10|[1-9])(?:\/10)?(?=\s|$)\s*/i);
    if (m) {
      rpe = Number(m[1]);
      rest = rest.slice(m[0].length);
    }
  }
  const note = rest.trim() ? rest.trim().slice(0, 500) : undefined;
  const entry = await saveEntry(chat, date, { status, ...(rpe ? { rpe } : {}), ...(note ? { note } : {}) });

  const title = planTitle(date) ?? "тренировка";
  const when = date === moscowDate(0) ? "сегодня" : shortDay(date);
  if (status === "skipped") {
    return { text: `⏭ Пропуск ${when} (${escapeHtml(title)}) записан.${note ? `\nПричина: ${escapeHtml(note)}` : ""}` };
  }
  const parts = [`✅ <b>${escapeHtml(title)}</b> — ${when}`];
  if (entry.rpe) parts.push(`RPE ${entry.rpe}`);
  if (entry.note) parts.push(`📝 ${escapeHtml(entry.note)}`);
  if (isStrengthDay(date)) {
    await setAwaiting(chat, date);
    parts.push("", weightsPrompt(date));
  }
  return {
    text: parts.join("\n"),
    reply_markup: entry.rpe ? undefined : rpeButtons(date)
  };
}

function entryLine(date: string, e: LogEntry | null): string {
  const title = planTitle(date) ?? "—";
  const rest = !isTrainingDay(date);
  const icon = e ? (e.status === "done" ? "✅" : "⏭") : rest ? "💤" : date < moscowDate(0) ? "▫️" : "🔜";
  let line = `${icon} ${shortDay(date)} · ${escapeHtml(title)}`;
  if (e?.rpe) line += ` · RPE ${e.rpe}`;
  if (e?.note) line += `\n      <i>${escapeHtml(e.note)}</i>`;
  return line;
}

/** /log — последние 14 дней */
export async function cmdLog(chat: string): Promise<Reply> {
  if (!storeConfigured()) return { text: NO_STORE };
  const today = moscowDate(0);
  const dates = Array.from({ length: 14 }, (_, i) => addDays(today, -13 + i)).filter((d) => planTitle(d) !== null);
  if (dates.length === 0) return { text: "В дневнике пока пусто." };
  const entries = await Promise.all(dates.map((d) => getEntry(chat, d)));
  const train = dates.filter((d) => isTrainingDay(d));
  const done = train.filter((d) => entries[dates.indexOf(d)]?.status === "done").length;
  const lines = dates.map((d, i) => entryLine(d, entries[i]));
  return {
    text:
      `<b>Дневник за 2 недели</b> — выполнено ${done} из ${train.length}\n\n` +
      lines.join("\n") +
      "\n\n✅ сделал · ⏭ пропуск · ▫️ не отмечено · 💤 отдых\nОтметить: /done 7 заметка · вчерашнее: /done вчера 8"
  };
}

/** /pr — список рекордов; /pr <название> <значение> — записать */
export async function cmdPr(chat: string, args: string): Promise<Reply> {
  if (!storeConfigured()) return { text: NO_STORE };
  const recs = (await kvGet<Records>(prKey(chat))) ?? {};
  const a = args.trim();
  if (!a) {
    const names = Object.keys(recs);
    if (names.length === 0) {
      return {
        text:
          "Рекордов пока нет.\n\nЗаписать: <code>/pr 5 км 26:40</code>, <code>/pr присед 100кг</code>, " +
          "<code>/pr wall balls 100 4:10</code> — значение последним словом."
      };
    }
    const lines = names.sort().map((n) => {
      const h = recs[n];
      const last = h[h.length - 1];
      const prev = h.length > 1 ? ` (было ${escapeHtml(h[h.length - 2].value)})` : "";
      return `🏅 <b>${escapeHtml(n)}</b>: ${escapeHtml(last.value)} · ${shortDay(last.date)}${prev}`;
    });
    return { text: `<b>Личные рекорды</b>\n\n${lines.join("\n")}` };
  }
  const m = a.match(/^(.+?)\s+(\S+)$/);
  if (!m) return { text: "Формат: <code>/pr название значение</code>, например <code>/pr 5 км 26:40</code>" };
  const name = m[1].toLowerCase().slice(0, 40);
  const value = m[2].slice(0, 20);
  const hist = recs[name] ?? [];
  hist.push({ value, date: moscowDate(0) });
  recs[name] = hist.slice(-10);
  await kvSet(prKey(chat), recs);
  const prev = hist.length > 1 ? `\nПредыдущий: ${escapeHtml(hist[hist.length - 2].value)}` : "";
  return { text: `🏅 Записал: <b>${escapeHtml(name)}</b> — ${escapeHtml(value)}${prev}` };
}

// ---------- Недельная сводка ----------

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const r0 = (x: number | null) => (x == null ? "—" : String(Math.round(x)));
const r1 = (x: number | null) => (x == null ? "—" : (Math.round(x * 10) / 10).toFixed(1));

function trend(cur: number | null, prev: number | null, unit = ""): string {
  if (cur == null || prev == null) return "";
  const d = Math.round(cur - prev);
  if (d === 0) return " (как на прошлой неделе)";
  return ` (${d > 0 ? "+" : ""}${d}${unit} к прошлой)`;
}

/** Сводка за неделю, в которую входит `today` (пн–вс, по сегодняшний день включительно). */
export async function weeklySummary(chat: string, today = moscowDate(0)): Promise<Reply> {
  const mon = weekStart(today);
  const days = Array.from({ length: 7 }, (_, i) => addDays(mon, i)).filter((d) => d <= today);
  const lines: string[] = [`📊 <b>Неделя ${shortDay(mon)} – ${shortDay(addDays(mon, 6))}</b>`];

  // Дневник
  if (storeConfigured()) {
    const entries = await Promise.all(days.map((d) => getEntry(chat, d)));
    const train = days.filter((d) => isTrainingDay(d));
    const doneDays = train.filter((d) => entries[days.indexOf(d)]?.status === "done");
    const skipped = train.filter((d) => entries[days.indexOf(d)]?.status === "skipped").length;
    const unmarked = train.length - doneDays.length - skipped;
    const rpes = entries.map((e) => e?.rpe).filter((x): x is number => typeof x === "number");
    lines.push("", "<b>Тренировки</b>");
    if (train.length === 0) {
      lines.push("По плану тренировок не было.");
    } else {
      let l = `Выполнено ${doneDays.length} из ${train.length}`;
      if (skipped) l += ` · пропущено ${skipped}`;
      if (unmarked) l += ` · не отмечено ${unmarked}`;
      lines.push(l);
      if (rpes.length) lines.push(`Средний RPE: ${r1(avg(rpes))}`);
      const missed = train.filter((d) => entries[days.indexOf(d)]?.status !== "done");
      if (missed.length) lines.push(`Не сделано: ${missed.map((d) => `${shortDay(d).slice(0, 2)} ${planTitle(d)}`).join(", ")}`);
    }
  }

  // WHOOP
  if (whoopConfigured() && (await isConnected(chat))) {
    try {
      const startISO = moscowMidnightISO(mon);
      const endISO = moscowMidnightISO(addDays(today, 1));
      const prevISO = moscowMidnightISO(addDays(mon, -7));
      const [cur, prev] = await Promise.all([
        getWhoopRange(chat, startISO, endISO),
        getWhoopRange(chat, prevISO, startISO)
      ]);
      const rec = avg(cur.recoveries);
      const zones = { green: 0, yellow: 0, red: 0 };
      for (const r of cur.recoveries) zones[zoneOf(r)]++;
      lines.push("", "<b>WHOOP</b>");
      if (rec != null) {
        lines.push(
          `Recovery в среднем ${r0(rec)}%${trend(rec, avg(prev.recoveries), "%")}\n` +
            `${ZONE_EMOJI.green} ${zones.green} · ${ZONE_EMOJI.yellow} ${zones.yellow} · ${ZONE_EMOJI.red} ${zones.red}`
        );
      }
      if (cur.hrv.length) lines.push(`HRV: ${r0(avg(cur.hrv))} мс${trend(avg(cur.hrv), avg(prev.hrv), " мс")}`);
      if (cur.sleepHours.length) {
        lines.push(
          `Сон: ${r1(avg(cur.sleepHours))} ч в среднем` + (cur.sleepPerf.length ? `, performance ${r0(avg(cur.sleepPerf))}%` : "")
        );
      }
      if (cur.strain.length) {
        lines.push(`Strain: ${r1(avg(cur.strain))} в день, максимум ${r1(Math.max(...cur.strain))}`);
      }
      if (zones.red >= 2) lines.push("⚠️ Два и больше красных дня — следующую неделю начни аккуратнее и добери сон.");
    } catch (err) {
      console.error("Hyrox weekly: whoop failed", err);
      lines.push("", "WHOOP сейчас не ответил — данные за неделю не подтянулись.");
    }
  }

  // Следующая неделя
  const nextMon = addDays(mon, 7);
  const next = Array.from({ length: 7 }, (_, i) => addDays(nextMon, i)).filter((d) => isTrainingDay(d));
  if (next.length) {
    lines.push("", `<b>Следующая неделя</b> — ${next.length} трен.`);
    lines.push(next.map((d) => `${shortDay(d).slice(0, 2)} ${planTitle(d)}`).join("\n"));
  }
  const left = daysToRace(today);
  if (left > 0) lines.push("", `🏁 До старта: ${left} дн.`);
  return { text: lines.join("\n") };
}
