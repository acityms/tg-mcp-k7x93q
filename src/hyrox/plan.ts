import { readFileSync } from "node:fs";
import path from "node:path";

/** План тренировок: дата YYYY-MM-DD → текст дня (HTML). Лежит в корне репозитория. */
export type Plan = Record<string, string>;

export const TZ = "Europe/Moscow";
export const RACE_DATE = "2027-02-11";

let plan: Plan | null = null;
export function loadPlan(): Plan {
  if (!plan) {
    const file = path.resolve(process.cwd(), "hyrox_plan.json");
    plan = JSON.parse(readFileSync(file, "utf-8")) as Plan;
  }
  return plan;
}

/** Дата YYYY-MM-DD по Москве со смещением в днях. */
export function moscowDate(offsetDays = 0, from = Date.now()): string {
  const d = new Date(from + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
}

/** Сдвиг даты YYYY-MM-DD на n дней. */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Понедельник недели, в которую входит дата. */
export function weekStart(date: string): string {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 = вс
  return addDays(date, dow === 0 ? -6 : 1 - dow);
}

/** Начало суток по Москве в ISO (UTC). */
export function moscowMidnightISO(date: string): string {
  return new Date(`${date}T00:00:00+03:00`).toISOString();
}

/** «Силовая A — ноги, толчок» — второй жирный заголовок дня. */
export function planTitle(date: string): string | null {
  const text = loadPlan()[date];
  if (!text) return null;
  const bolds = [...text.matchAll(/<b>(.*?)<\/b>/g)].map((m) => m[1]);
  return bolds[1] ?? bolds[0] ?? null;
}

export function isTrainingDay(date: string): boolean {
  const t = planTitle(date);
  return t !== null && !/^Отдых/i.test(t);
}

/** «Пн 08.12» */
export function shortDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  const dow = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"][d.getUTCDay()];
  return `${dow} ${date.slice(8, 10)}.${date.slice(5, 7)}`;
}

export function daysToRace(today = moscowDate()): number {
  return Math.round((Date.parse(RACE_DATE) - Date.parse(today)) / 86_400_000);
}
