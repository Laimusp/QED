import { readFile } from "node:fs/promises";

/** Кэш ответов API на 30 секунд. */
export async function cached(key: string): Promise<string | null> {
  const hit = memo.get(key);
  if (hit && hit.until > Date.now()) return hit.value; // свежая запись
  return null;
}

const memo = new Map<string, { value: string; until: number }>();
