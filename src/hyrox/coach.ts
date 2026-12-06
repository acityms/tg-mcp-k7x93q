import { aiConfigured, askClaude, sanitizeTelegramHtml } from "./ai.js";
import { kvGet, kvSet, storeConfigured } from "./store.js";
import { addDays, daysToRace, moscowMidnightISO, planTitle, shortDay } from "./plan.js";
import { ZONE_EMOJI, WhoopScopeError, getWorkouts, getWhoopDay, isConnected, whoopConfigured, type WhoopDay, type WhoopWorkout } from "./whoop.js";

/**
 * Claude как тренер:
 *  1) переписывает тренировку дня под жёлтый/красный Recovery;
 *  2) пишет разбор выполненной тренировки по данным WHOOP.
 */

const COACH =
  "Ты опытный тренер по Hyrox. Спортсмен — мужчина, готовится к первому старту Hyrox Men Open Doubles 11.02.2027 " +
  "в паре. Тренируется 5 раз в неделю, в зале нет саней (sled), восстановление отслеживает WHOOP. " +
  "Пиши по-русски, коротко и по делу, без воды и без приветствий. Форматирование — только Telegram HTML: " +
  "<b>, <i>, <code>. Никакого Markdown, заголовков с #, таблиц и других тегов.";

const ZONE_NAME = { green: "зелёный", yellow: "жёлтый", red: "красный" } as const;

function recoveryLine(d: WhoopDay): string {
  const parts = [`Recovery ${d.recovery}% (${d.zone ? ZONE_NAME[d.zone] : "?"})`];
  if (d.hrv != null) parts.push(`HRV ${d.hrv} мс`);
  if (d.rhr != null) parts.push(`пульс покоя ${d.rhr}`);
  if (d.sleepHours != null) parts.push(`сон ${d.sleepHours} ч`);
  if (d.sleepPerf != null) parts.push(`sleep performance ${d.sleepPerf}%`);
  if (d.strainYesterday != null) parts.push(`Strain вчера ${d.strainYesterday.toFixed(1)}`);
  return parts.join(", ");
}

/**
 * Тренировка, переписанная под Recovery. null — корректировать не нужно (зелёный, нет данных,
 * нет ключа Claude) или не получилось: тогда показываем план как есть.
 */
export async function adjustPlan(chat: string, date: string, planText: string, d: WhoopDay): Promise<string | null> {
  if (!aiConfigured() || !d.fresh || !d.zone || d.zone === "green" || d.recovery == null) return null;
  if (!/По Recovery/i.test(planText)) return null;
  const cacheKey = `hyrox:adj:${chat}:${date}:${d.zone}`;
  if (storeConfigured()) {
    const cached = await kvGet<string>(cacheKey).catch(() => null);
    if (cached) return cached;
  }
  const prompt =
    `Сегодня у спортсмена ${recoveryLine(d)}.\n\n` +
    "Вот тренировка дня из плана (Telegram HTML):\n<plan>\n" +
    planText +
    "\n</plan>\n\n" +
    `Перепиши тренировку под сегодняшнюю зону ${ZONE_EMOJI[d.zone]} (${ZONE_NAME[d.zone]}). Правила:\n` +
    "1. Возьми строку для этой зоны из блока «По Recovery» и примени её к каждому упражнению конкретно: " +
    "если «минус 1 подход» — уменьши число подходов в каждой строке (4 × 8 → 3 × 8); если «RPE ≤ 7» — исправь RPE; " +
    "если «без финишера» — убери финишер; если «Z1/Z2», «30–40 мин» — поменяй длительность и зону; " +
    "если зона предлагает отдых или мобилити вместо тренировки — так и напиши вместо упражнений.\n" +
    "2. Сохрани первую строку с датой, заголовок тренировки, нумерацию и формат строк «N. Название — подходы × повторы» " +
    "(названия упражнений не меняй — по ним бот подставляет прошлые веса). Не добавляй новых упражнений.\n" +
    "3. Блок «По Recovery» убери. Вместо него одной строкой: «✅ <b>Скорректировано под " +
    `${ZONE_EMOJI[d.zone]} ${d.recovery}%</b>: …» — что именно изменено, до 15 слов.\n` +
    "4. Если в плане есть строка «🎯 Strain тренировки» — поправь целевой диапазон вниз под зону. Строку «До старта» оставь.\n" +
    "5. Выведи только готовый текст тренировки, без пояснений до и после.";
  try {
    const out = sanitizeTelegramHtml(await askClaude(COACH, prompt, 1200));
    if (storeConfigured()) await kvSet(cacheKey, out, 2 * 86_400).catch(() => {});
    return out;
  } catch (err) {
    console.error("Coach: adjustPlan failed", err);
    return null;
  }
}

// ---------- Разбор тренировки ----------

const fmtMin = (ms: number) => `${Math.round(ms / 60_000)} мин`;
const hhmm = (iso: string) =>
  new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

function workoutFacts(w: WhoopWorkout): string {
  const s = w.score;
  const parts = [
    `${w.sport_name ?? "тренировка"} ${hhmm(w.start)}–${hhmm(w.end)} (${fmtMin(Date.parse(w.end) - Date.parse(w.start))})`
  ];
  if (!s || w.score_state !== "SCORED") return parts[0] + " — WHOOP ещё считает данные";
  if (s.strain != null) parts.push(`Strain ${s.strain.toFixed(1)}`);
  if (s.average_heart_rate != null) parts.push(`средний пульс ${s.average_heart_rate}`);
  if (s.max_heart_rate != null) parts.push(`максимальный ${s.max_heart_rate}`);
  if (s.kilojoule != null) parts.push(`${Math.round(s.kilojoule / 4.184)} ккал`);
  if (s.distance_meter) parts.push(`${(s.distance_meter / 1000).toFixed(2)} км`);
  const z = s.zone_durations;
  if (z) {
    const names = ["zero", "one", "two", "three", "four", "five"];
    const zs = names
      .map((n, i) => [i, z[`zone_${n}_milli`] ?? 0] as const)
      .filter(([, ms]) => ms >= 30_000)
      .map(([i, ms]) => `Z${i} ${fmtMin(ms)}`);
    if (zs.length) parts.push(`пульсовые зоны: ${zs.join(", ")}`);
  }
  return parts.join(", ");
}

export type ReviewResult =
  | { kind: "ok"; text: string }
  | { kind: "no_workout" | "not_scored" | "no_scope" | "unavailable"; text: string };

/** Разбор тренировок за день по данным WHOOP. */
export async function reviewWorkout(
  chat: string,
  date: string,
  diary: { rpe?: number; note?: string } | null,
  planText: string | null
): Promise<ReviewResult> {
  if (!whoopConfigured() || !(await isConnected(chat))) {
    return { kind: "unavailable", text: "Для разбора нужен WHOOP: /whoop_connect." };
  }
  if (!aiConfigured()) return { kind: "unavailable", text: "Разбор тренировок пока не настроен на сервере (нужен ANTHROPIC_API_KEY)." };

  let workouts: WhoopWorkout[];
  try {
    workouts = await getWorkouts(chat, moscowMidnightISO(date), moscowMidnightISO(addDays(date, 1)));
  } catch (err) {
    if (err instanceof WhoopScopeError) {
      return { kind: "no_scope", text: "WHOOP не дал доступ к тренировкам. Переподключи: /whoop_connect — и разреши доступ ещё раз." };
    }
    console.error("Coach: workouts failed", err);
    return { kind: "unavailable", text: "WHOOP сейчас не отвечает, попробуй разбор чуть позже." };
  }
  if (workouts.length === 0) {
    return {
      kind: "no_workout",
      text: "В WHOOP пока нет тренировки за этот день. Если ты её только закончил — подожди синхронизации и нажми «🔄 Разбор»."
    };
  }
  if (workouts.every((w) => w.score_state !== "SCORED")) {
    return { kind: "not_scored", text: "WHOOP ещё считает тренировку. Нажми «🔄 Разбор» через пару минут." };
  }

  const cacheKey = `hyrox:review:${chat}:${date}:${workouts.map((w) => w.id).join(",")}:${diary?.rpe ?? ""}`;
  if (storeConfigured()) {
    const cached = await kvGet<string>(cacheKey).catch(() => null);
    if (cached) return { kind: "ok", text: cached };
  }

  let day: WhoopDay | null = null;
  try {
    day = await getWhoopDay(chat);
  } catch {
    /* не критично */
  }
  const tomorrow = planTitle(addDays(date, 1));
  const prompt =
    `Дата: ${shortDay(date)}. До старта ${daysToRace(date)} дн.\n` +
    (planText ? `План на день:\n<plan>\n${planText}\n</plan>\n` : "По плану сегодня тренировки не было.\n") +
    `Данные WHOOP по тренировкам за день:\n${workouts.map((w) => "- " + workoutFacts(w)).join("\n")}\n` +
    (day?.fresh ? `Утреннее восстановление: ${recoveryLine(day)}.\n` : "") +
    (diary?.rpe ? `Самооценка тяжести: RPE ${diary.rpe}.\n` : "") +
    (diary?.note ? `Заметка спортсмена: ${diary.note}\n` : "") +
    (tomorrow ? `Завтра по плану: ${tomorrow}.\n` : "") +
    "\nНапиши разбор тренировки, 4–6 коротких предложений:\n" +
    "— что сделано и совпало ли с планом (длительность, целевой Strain, пульсовые зоны);\n" +
    "— одна главная мысль про интенсивность (недобрал/перебрал/в точку), с цифрами;\n" +
    "— конкретный совет на восстановление и на завтрашнюю тренировку.\n" +
    "Начни строкой «<b>Разбор тренировки</b>». Не пересказывай все цифры подряд, выбирай важное.";
  try {
    const text = sanitizeTelegramHtml(await askClaude(COACH, prompt, 700));
    if (storeConfigured()) await kvSet(cacheKey, text, 7 * 86_400).catch(() => {});
    return { kind: "ok", text };
  } catch (err) {
    console.error("Coach: review failed", err);
    return { kind: "unavailable", text: "Не получилось написать разбор — попробуй «🔄 Разбор» чуть позже." };
  }
}
