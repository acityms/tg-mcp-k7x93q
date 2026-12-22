/**
 * Маленькое key-value хранилище поверх Upstash Redis (REST API, бесплатный тариф).
 *
 * Зачем: Whoop выдаёт новый refresh-токен при каждом обновлении, а диск на бесплатном
 * Render стирается при каждом засыпании/деплое. Токены нужно хранить снаружи.
 *
 * Переменные окружения: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN.
 */

export function storeConfigured(): boolean {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

async function redis<T = unknown>(command: (string | number)[]): Promise<T> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Upstash Redis не настроен (UPSTASH_REDIS_REST_URL / _TOKEN).");
  const res = await fetch(url.replace(/\/$/, ""), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command.map(String)),
    signal: AbortSignal.timeout(8000)
  });
  const data = (await res.json()) as { result?: T; error?: string };
  if (!res.ok || data.error) throw new Error(`Upstash error: ${data.error || res.status}`);
  return data.result as T;
}

export async function kvGet<T>(key: string): Promise<T | null> {
  const raw = await redis<string | null>(["GET", key]);
  return raw == null ? null : (JSON.parse(raw) as T);
}

export async function kvSet(key: string, value: unknown, ttlSec?: number): Promise<void> {
  const cmd: (string | number)[] = ["SET", key, JSON.stringify(value)];
  if (ttlSec) cmd.push("EX", ttlSec);
  await redis(cmd);
}

export async function kvDel(key: string): Promise<void> {
  await redis(["DEL", key]);
}

/** Атомарно забрать и удалить значение (для одноразового OAuth state). */
export async function kvTake<T>(key: string): Promise<T | null> {
  const raw = await redis<string | null>(["GETDEL", key]);
  return raw == null ? null : (JSON.parse(raw) as T);
}

export async function setAdd(key: string, member: string): Promise<void> {
  await redis(["SADD", key, member]);
}

export async function setRemove(key: string, member: string): Promise<void> {
  await redis(["SREM", key, member]);
}

export async function setMembers(key: string): Promise<string[]> {
  return (await redis<string[]>(["SMEMBERS", key])) || [];
}

/** SET NX с TTL: true — ключ занят нами, false — уже кем-то занят (замок). */
export async function kvSetNX(key: string, value: unknown, ttlSec: number): Promise<boolean> {
  const r = await redis<string | null>(["SET", key, JSON.stringify(value), "NX", "EX", ttlSec]);
  return r === "OK";
}
