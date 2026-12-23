// ── Vault-wide search ─────────────────────────────────────────────
// Returns structured hits (not a pre-formatted text blob) so the
// frontend can render a clean, human list instead of dumping raw
// markdown lines and file paths at the user.
import type { VaultAdapter } from "../vault/adapter";

export type SearchHit = {
  folder: string;    // top-level vault folder, e.g. "Todos", "Gym"
  label: string;     // human label for that folder, e.g. "Task", "Workout"
  date: string | null;      // raw YYYY-MM-DD / YYYY-MM from the filename, for sorting
  dateLabel: string | null; // "18 Dec 2026" / "Dec 2026", for display
  text: string;      // the matching line, with list/checkbox markup stripped
  done?: boolean;    // for task lines — whether it was checked off
};

export type SearchResult = {
  query: string;
  total: number;
  hits: SearchHit[];
  truncated: boolean; // true when more than `hits.length` matches exist
};

const FOLDER_LABELS: Record<string, string> = {
  Todos: "Task",
  Notes: "Note",
  Gym: "Workout",
  Expenses: "Expense",
  Habits: "Habit",
  Ideas: "Idea",
  Links: "Reading list",
  Reminders: "Reminder",
  Reviews: "Weekly review",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dateInfoFor(path: string): { date: string | null; dateLabel: string | null } {
  const full = path.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (full) return { date: full[0], dateLabel: `${parseInt(full[3], 10)} ${MONTHS[parseInt(full[2], 10) - 1]} ${full[1]}` };
  const month = path.match(/(\d{4})-(\d{2})(?!-\d{2})/);
  if (month) return { date: month[0], dateLabel: `${MONTHS[parseInt(month[2], 10) - 1]} ${month[1]}` };
  return { date: null, dateLabel: null };
}

// Strips "- [ ] "/"- [x] ", "✅ "/"⬜ "/"🏆 " and plain "- " bullet markup
// so what's shown reads like a sentence, not raw markdown.
function cleanLine(raw: string): { text: string; done?: boolean } {
  let t = raw.trim();
  const task = t.match(/^-\s*\[( |x)\]\s*/i);
  if (task) return { text: t.slice(task[0].length).trim(), done: task[1].toLowerCase() === "x" };
  const emoji = t.match(/^(✅|⬜|🏆|⚠️)\s*/);
  if (emoji) t = t.slice(emoji[0].length);
  const dash = t.match(/^-\s+/);
  if (dash) t = t.slice(dash[0].length);
  return { text: t.trim() };
}

export async function findInVault(vault: VaultAdapter, query: string): Promise<SearchResult> {
  const files = await vault.loadAll(0);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const dateOf = (p: string) => p.match(/\d{4}-\d{2}(-\d{2})?/)?.[0] ?? "";
  const paths = [...files.keys()].sort((a, b) => dateOf(b).localeCompare(dateOf(a)) || a.localeCompare(b));

  const all: SearchHit[] = [];
  for (const p of paths) {
    const folder = p.split("/")[0];
    const { date, dateLabel } = dateInfoFor(p);
    for (const line of files.get(p)!.split("\n")) {
      const t = line.trim();
      // Skip markdown headers ("# Reminders", "# Weekly Review — ...")
      // and boilerplate from empty, never-touched folders — neither is
      // real content a person is searching for.
      if (!t || t.startsWith("#")) continue;
      if (!words.every(w => t.toLowerCase().includes(w))) continue;
      const { text, done } = cleanLine(t);
      if (!text) continue;
      all.push({ folder, label: FOLDER_LABELS[folder] ?? folder, date, dateLabel, text, done });
    }
  }

  const MAX = 15;
  return { query, total: all.length, hits: all.slice(0, MAX), truncated: all.length > MAX };
}