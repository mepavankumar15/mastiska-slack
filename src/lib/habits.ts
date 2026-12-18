// ── Habits (Habits/YYYY-MM.md) ───────────────────────────────────────
import type { VaultAdapter } from "../vault/adapter";

export type HabitLog = { date: string; name: string; value: string };
const HABIT_LINE = /^- (\d{4}-\d{2}-\d{2}) \| ([^|]+) \| (.*)$/;

export function parseHabits(content: string): HabitLog[] {
  const out: HabitLog[] = [];
  for (const line of content.split("\n")) {
    const m = line.match(HABIT_LINE);
    if (m) out.push({ date: m[1], name: m[2].trim(), value: m[3].trim() });
  }
  return out;
}

export async function loadHabits(vault: VaultAdapter, months: string[]): Promise<HabitLog[]> {
  const files = await Promise.all(
    months.map(m => (vault.readCached ? vault.readCached(`Habits/${m}.md`) : vault.read(`Habits/${m}.md`)))
  );
  const all: HabitLog[] = [];
  for (const f of files) if (f) all.push(...parseHabits(f.content));
  return all;
}