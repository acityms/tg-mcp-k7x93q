/**
 * Вызов Claude (Anthropic Messages API) для корректировки плана и разбора тренировок.
 * Переменные окружения: ANTHROPIC_API_KEY, необязательно ANTHROPIC_MODEL.
 */

const API_URL = "https://api.anthropic.com/v1/messages";
const DEFAULT_MODEL = "claude-sonnet-5-5";

export function aiConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

export async function askClaude(system: string, user: string, maxTokens = 1200): Promise<string> {
  const key = (process.env.ANTHROPIC_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  if (!key) throw new Error("ANTHROPIC_API_KEY не задан");
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: user }]
    }),
    signal: AbortSignal.timeout(45_000)
  });
  const data = (await res.json().catch(() => ({}))) as {
    content?: { type: string; text?: string }[];
    error?: { message?: string };
  };
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${data.error?.message ?? "error"}`);
  const text = (data.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("")
    .trim();
  if (!text) throw new Error("Claude API: пустой ответ");
  return text;
}

/**
 * Telegram принимает ограниченный HTML. Экранируем всё, затем возвращаем
 * только разрешённые теги без атрибутов: b, i, u, s, code.
 */
export function sanitizeTelegramHtml(text: string): string {
  const escaped = text
    .replace(/^```[a-z]*\n?|```$/gm, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  // Возвращаем разрешённые теги, следя за вложенностью: лишние закрывающие выкидываем,
  // незакрытые закрываем в конце — иначе Telegram отвергнет сообщение.
  const stack: string[] = [];
  const restored = escaped.replace(/&lt;(\/?)(b|i|u|s|code)&gt;/g, (_m, close: string, tag: string) => {
    if (!close) {
      stack.push(tag);
      return `<${tag}>`;
    }
    if (stack[stack.length - 1] === tag) {
      stack.pop();
      return `</${tag}>`;
    }
    return "";
  });
  return restored + stack.reverse().map((t) => `</${t}>`).join("");
}
