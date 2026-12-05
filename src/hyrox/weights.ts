import { kvDel, kvGet, kvSet, storeConfigured } from "./store.js";
import { loadPlan, moscowDate, planTitle, shortDay } from "./plan.js";

/**
 * Рабочие веса на силовых.
 *
 * Упражнения берутся из плана дня: строки вида «1. Присед со штангой — 4 × 8–10».
 * Вес привязывается к названию упражнения, поэтому через неделю бот показывает,
 * сколько было в прошлый раз.
 *
 * Redis:
 *   hyrox:w:<chat>      — { "<название>": [{ date, value }] }
 *   hyrox:await:<chat>  — дата, для которой бот ждёт веса обычным сообщением (12 ч)
 */

type History = Record<string, { date: string; value: string }[]>;
export interface Exercise {
  n: number;
  name: string;
}

const wKey = (chat: string) => `hyrox:w:${chat}`;
const awaitKey = (chat: string) => `hyrox:await:${chat}`;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function isStrengthDay(date: string): boolean {
  return /^Силовая/i.test(planTitle(date) ?? "");
}

/** Упражнения с весом из плана дня (без пресса и финишера). */
export function strengthExercises(date: string): Exercise[] {
  if (!isStrengthDay(date)) return [];
  const text = loadPlan()[date] ?? "";
  const out: Exercise[] = [];
  for (const m of text.matchAll(/^(\d+)\.\s+(.+?)\s+—\s/gm)) {
    const name = m[2].trim();
    if (/^(Финишер|Пресс)/i.test(name)) continue;
    out.push({ n: Number(m[1]), name });
  }
  return out;
}

const keyOf = (name: string) => name.toLowerCase();

async function history(chat: string): Promise<History> {
  return (await kvGet<History>(wKey(chat))) ?? {};
}

function lastBefore(h: History, name: string, date: string) {
  const list = (h[keyOf(name)] ?? []).filter((e) => e.date < date);
  return list[list.length - 1];
}

/** Подпись «прошлый раз: …» под каждым упражнением в тексте тренировки. */
export async function annotateWeights(chat: string, date: string, text: string): Promise<string> {
  if (!storeConfigured()) return text;
  const ex = strengthExercises(date);
  if (ex.length === 0) return text;
  let h: History;
  try {
    h = await history(chat);
  } catch {
    return text;
  }
  const byName = new Map(ex.map((e) => [e.name, e]));
  const lines = text.split("\n").map((line) => {
    const m = line.match(/^(\d+)\.\s+(.+?)\s+—\s/);
    if (!m || !byName.has(m[2].trim())) return line;
    const prev = lastBefore(h, m[2].trim(), date);
    return prev ? `${line}\n    <i>↳ прошлый раз: ${esc(prev.value)} (${shortDay(prev.date)})</i>` : line;
  });
  return lines.join("\n");
}

export function weightsPrompt(date: string): string {
  const ex = strengthExercises(date);
  const list = ex.map((e) => `${e.n}. ${esc(e.name)}`).join("\n");
  return (
    "🏋️ <b>Впиши рабочие веса</b> — просто ответь сообщением, по строке на упражнение:\n" +
    `<code>1 80\n2 2×16\n4 40</code>\n` +
    "Можно подробнее: <code>1 80×8, 85×6</code>. Пропусти то, что не нужно.\n\n" +
    list
  );
}

export async function setAwaiting(chat: string, date: string): Promise<void> {
  await kvSet(awaitKey(chat), date, 12 * 3600);
}

/** Дата, для которой ждём веса, если пользователь только что отметил силовую. */
export async function getAwaiting(chat: string): Promise<string | null> {
  return kvGet<string>(awaitKey(chat));
}

/** Похоже ли сообщение на список весов: каждая строка начинается с номера. */
export function looksLikeWeights(text: string): boolean {
  const parts = text.split(/[\n;]+/).map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^\d{1,2}[.)]?\s+\S/.test(p));
}

/** Разбор «1 80\n2 2×16» или «1 80; 2 24» и сохранение. */
export async function saveWeights(chat: string, date: string, text: string): Promise<string> {
  if (!storeConfigured()) return "Дневник пока не настроен на сервере (нужен Upstash Redis).";
  const ex = strengthExercises(date);
  if (ex.length === 0) {
    return `${shortDay(date)} по плану не силовая — веса записывать некуда.`;
  }
  const byNum = new Map(ex.map((e) => [e.n, e]));
  const h = await history(chat);
  const saved: string[] = [];
  const unknown: string[] = [];
  for (const part of text.split(/[\n;]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d{1,2})[.)]?\s+(.+)$/);
    const e = m ? byNum.get(Number(m[1])) : undefined;
    if (!m || !e) {
      unknown.push(part);
      continue;
    }
    const value = m[2].replace(/\s*кг\s*$/i, "").trim().slice(0, 40);
    const k = keyOf(e.name);
    const list = (h[k] ?? []).filter((x) => x.date !== date);
    const prev = list.filter((x) => x.date < date).pop();
    list.push({ date, value });
    list.sort((a, b) => a.date.localeCompare(b.date));
    h[k] = list.slice(-20);
    saved.push(`${e.n}. ${esc(e.name)}: <b>${esc(value)}</b>${prev ? ` <i>(было ${esc(prev.value)})</i>` : ""}`);
  }
  if (saved.length) {
    await kvSet(wKey(chat), h);
    await kvDel(awaitKey(chat));
  }
  let reply = saved.length ? `🏋️ Записал веса за ${shortDay(date)}:\n${saved.join("\n")}` : "Не нашёл ни одного упражнения.";
  if (unknown.length) {
    reply += `\n\nНе понял: ${unknown.map(esc).join("; ")}\nНомера упражнений сегодня: ${ex.map((e) => e.n).join(", ")}.`;
  }
  return reply;
}

/** /w [вчера] [веса] */
export async function cmdW(chat: string, args: string): Promise<string> {
  if (!storeConfigured()) return "Дневник пока не настроен на сервере (нужен Upstash Redis).";
  let rest = args.trim();
  let date = moscowDate(0);
  const y = rest.match(/^(вчера|yesterday)(?=\s|$)\s*/i);
  if (y) {
    date = moscowDate(-1);
    rest = rest.slice(y[0].length);
  }
  if (!rest) {
    // ближайшая силовая назад, если сегодня не она
    if (!isStrengthDay(date)) {
      for (let i = 1; i <= 3; i++) {
        const d = moscowDate(-i);
        if (isStrengthDay(d)) {
          date = d;
          break;
        }
      }
    }
    if (!isStrengthDay(date)) return "Ближайших силовых по плану нет — веса записывать некуда.";
    await setAwaiting(chat, date);
    return `${shortDay(date)} · ${esc(planTitle(date) ?? "")}\n\n${weightsPrompt(date)}`;
  }
  // «/w 1 80 2 24» в одну строку → разбиваем по номерам упражнений
  const nums = strengthExercises(date).map((e) => e.n).join("|");
  const normalized =
    nums && !/[\n;]/.test(rest) ? rest.replace(new RegExp(`\\s+(?=(?:${nums})\\s+\\S)`, "g"), "\n") : rest;
  return saveWeights(chat, date, normalized);
}

/** /weights — прогресс по упражнениям */
export async function cmdWeights(chat: string): Promise<string> {
  if (!storeConfigured()) return "Дневник пока не настроен на сервере (нужен Upstash Redis).";
  const h = await history(chat);
  const names = Object.keys(h).filter((k) => h[k].length);
  if (names.length === 0) {
    return "Весов пока нет. После силовой нажми «✅ Сделал» — бот попросит веса. Или напиши <code>/w 1 80; 2 24</code>.";
  }
  const lines = names.sort().map((k) => {
    const list = h[k].slice(-5);
    const label = k.charAt(0).toUpperCase() + k.slice(1);
    return `<b>${esc(label)}</b>\n${list.map((e) => `${shortDay(e.date).slice(3)} ${esc(e.value)}`).join(" → ")}`;
  });
  return `🏋️ <b>Рабочие веса</b>\n\n${lines.join("\n\n")}`;
}
