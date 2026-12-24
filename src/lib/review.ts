// ── Weekly review ─────────────────────────────────────────────────
import type { VaultAdapter } from "../vault/adapter";
import { istDate } from "./dates";
import { parseTasks } from "./tasks";
import { parseExpenses, byCategoryText } from "./expenses";
import { parseHabits } from "./habits";
import { askAI } from "./ai";

const dayRange = (n: number) => [...Array(n)].map((_, i) => istDate(-(n - 1 - i))); // oldest → today
const monthsOf = (days: string[]) => [...new Set(days.map(d => d.slice(0, 7)))];
const errMsg = (e: unknown) => (e instanceof Error ? e.message : "unknown");

export async function buildWeeklyReview(
  vault: VaultAdapter,
  groqKey: string | undefined,
  groqModel: string,
  aiBaseUrl?: string
): Promise<{ text: string; saved: boolean }> {
  const files = await vault.loadAll(0);
  const get = (p: string) => files.get(p) ?? "";
  const days = dayRange(7);
  const inWeek = (line: string) => { const m = line.match(/_\((\d{4}-\d{2}-\d{2})/); return !!m && days.includes(m[1]); };

  let done = 0, total = 0;
  const unfinished: string[] = [];
  // Same task text showing up unfinished on 2+ different days this week
  // is exactly the "keeps getting carried over" pattern worth calling
  // out by name, rather than burying it in a generic summary.
  const unfinishedCounts = new Map<string, number>();
  for (const d of days) {
    const ts = parseTasks(get(`Todos/${d}.md`));
    total += ts.length;
    done += ts.filter(t => t.done).length;
    ts.filter(t => !t.done).forEach(t => {
      unfinished.push(t.text);
      const key = t.text.trim().toLowerCase();
      unfinishedCounts.set(key, (unfinishedCounts.get(key) ?? 0) + 1);
    });
  }
  const repeatedUnfinished = [...unfinishedCounts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([text, count]) => `"${text}" — unfinished on ${count} of the last 7 days`);
  const gym = days.filter(d => get(`Gym/${d}.md`).trim());
  const notes = days.filter(d => get(`Notes/${d}.md`).trim());
  const noteCount = notes.reduce((n, d) => n + (get(`Notes/${d}.md`).match(/^### /gm)?.length ?? 0), 0);
  const ideas = [...get("Ideas/content-ideas.md").split("\n"), ...get("Ideas/project-ideas.md").split("\n")]
    .filter(l => l.startsWith("- ") && inWeek(l));
  const links = get("Links/reading-list.md").split("\n").filter(l => l.startsWith("- ") && inWeek(l));
  const expenses = monthsOf(days).flatMap(m => parseExpenses(get(`Expenses/${m}.md`))).filter(e => days.includes(e.date));
  const spent = expenses.reduce((s, e) => s + e.amount, 0);
  const habits = monthsOf(days).flatMap(m => parseHabits(get(`Habits/${m}.md`))).filter(h => days.includes(h.date));
  const habitDays = new Map<string, Set<string>>();
  habits.forEach(h => habitDays.set(h.name, (habitDays.get(h.name) ?? new Set()).add(h.date)));

  const pct = total ? Math.round((done / total) * 100) : 0;
  const stats = [
    `Tasks: ${total ? `${done}/${total} done (${pct}%)` : "none planned"}`,
    `Gym: ${gym.length} session${gym.length === 1 ? "" : "s"}`,
    `Notes: ${noteCount} · Ideas: ${ideas.length} · Links: ${links.length}`,
    `Spent: ₹${Math.round(spent)}`,
    habitDays.size ? `Habits: ${[...habitDays.entries()].map(([n, s]) => `${n} ${s.size}/7`).join(", ")}` : "",
  ].filter(Boolean).join("\n");
  const header = `Weekly review — ${days[0]} → ${days[6]}\n\n${stats}`;

  const hasData = total || gym.length || noteCount || ideas.length || links.length || expenses.length || habits.length;
  if (!hasData) return { text: `${header}\n\nNothing logged this week yet — capture a few thoughts and there'll be more to work with next time.`, saved: false };

  const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
  const context = [
    `TASKS: ${done}/${total} done. Unfinished: ${unfinished.join("; ") || "none"}`,
    `REPEATED UNFINISHED TASKS:\n${repeatedUnfinished.join("\n") || "none"}`,
    `GYM SESSIONS (${gym.length}):\n${gym.map(d => `[${d}] ${cap(get(`Gym/${d}.md`).replace(/^# .*\n/, "").trim(), 500)}`).join("\n")}`,
    `NOTES:\n${cap(notes.map(d => `[${d}] ${get(`Notes/${d}.md`).replace(/^# .*\n/, "").trim()}`).join("\n"), 6000)}`,
    `IDEAS:\n${ideas.join("\n")}`,
    `LINKS SAVED:\n${cap(links.join("\n"), 1500)}`,
    `SPENDING:\n${expenses.length ? byCategoryText(expenses) : "none"}`,
    `HABITS:\n${[...habitDays.entries()].map(([n, s]) => `${n}: ${s.size}/7 days`).join("\n") || "none"}`,
  ].join("\n\n");

  let ai: string;
  if (!groqKey) {
    ai = "(Add your AI key in Settings to get an AI-written summary alongside these numbers.)";
  } else {
    try {
      ai = await askAI(
        groqKey,
        groqModel,
        "You are a thoughtful second-brain coach reviewing the user's week from their own logs. Write: What went well (2-3 bullets), What slipped (1-3 bullets), Themes in my notes and ideas (1-3 bullets), Focus for next week (exactly 3 concrete bullets). If REPEATED UNFINISHED TASKS lists anything, add one final section called 'Nudges' with exactly 1-2 short, direct suggestions that name the specific task and ask whether to just do it today or drop it for good — e.g. \"You've carried over 'call dentist' 4 days running — want to just knock it out today, or take it off the list?\". If REPEATED UNFINISHED TASKS says none, omit the Nudges section entirely — do not invent one. Plain text, no markdown headers. Under 250 words. Use ONLY the data given — do not invent events. Address the user as 'you'.",
        context,
        aiBaseUrl
      );
    } catch (e) {
      ai = `(AI summary unavailable: ${errMsg(e)})`;
    }
  }
  const saved = await vault.write(`Reviews/${istDate()}.md`, `# Weekly Review — ${days[0]} → ${days[6]}\n\n${stats}\n\n${ai}`, false);
  return { text: `${header}\n\n${ai}`, saved };
}