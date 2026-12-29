// ── Tasks (Todos/YYYY-MM-DD.md) ──────────────────────────────────────
// Identical parsing/formatting logic to the original bot — the only
// change is that every function now takes a VaultAdapter argument
// instead of reaching for global vaultRead/vaultWrite.
import type { VaultAdapter } from "../vault/adapter";

export type Task = { done: boolean; text: string };
const TASK_LINE = /^- \[( |x)\] (.+)$/i;

export function parseTasks(content: string): Task[] {
  const out: Task[] = [];
  for (const line of content.split("\n")) {
    const m = line.match(TASK_LINE);
    if (m) out.push({ done: m[1].toLowerCase() === "x", text: m[2] });
  }
  return out;
}

export function formatTasks(tasks: Task[]): string {
  return tasks.map((t, i) => `${t.done ? "✅" : "⬜"} ${i + 1}. ${t.text}`).join("\n");
}

export async function loadTasks(vault: VaultAdapter, date: string): Promise<Task[]> {
  // readCached serves a shared, short-lived vault snapshot instead of a
  // live GitHub API round trip — this is a read-only view, so a few
  // seconds of staleness is fine and it makes repeat loads instant.
  const f = vault.readCached ? await vault.readCached(`Todos/${date}.md`) : await vault.read(`Todos/${date}.md`);
  return f ? parseTasks(f.content) : [];
}

// "someday" is just another date-shaped file (Todos/someday.md) — the
// undated backlog column in the weekly grid. Every function here already
// takes `date` as an opaque string, so reusing it needs no special-casing.
export async function addTasks(vault: VaultAdapter, date: string, items: string[]): Promise<boolean> {
  return vault.appendEntry(
    `Todos/${date}.md`,
    `# Tasks — ${date}\n\n`,
    items.map(t => `- [ ] ${t}`).join("\n")
  );
}

export async function deleteTask(vault: VaultAdapter, date: string, index: number): Promise<{ ok: boolean } | null> {
  const f = await vault.read(`Todos/${date}.md`);
  if (!f) return null;
  let n = 0;
  const lines = f.content
    .split("\n")
    .filter(l => !l.startsWith("**Result:**"))
    .filter(l => {
      const m = l.match(TASK_LINE);
      if (!m) return true;
      n++;
      return n !== index;
    });
  const ok = await vault.write(`Todos/${date}.md`, lines.join("\n").trimEnd(), false);
  return { ok };
}

// Moves one task (1-based position within its day, same numbering as
// markDone) from one date file to another, preserving its done state.
export async function moveTask(vault: VaultAdapter, fromDate: string, index: number, toDate: string): Promise<boolean> {
  if (fromDate === toDate) return true;
  const f = await vault.read(`Todos/${fromDate}.md`);
  if (!f) return false;
  let n = 0;
  let moved: { text: string; done: boolean } | null = null;
  const lines = f.content
    .split("\n")
    .filter(l => !l.startsWith("**Result:**"))
    .filter(l => {
      const m = l.match(TASK_LINE);
      if (!m) return true;
      n++;
      if (n === index) { moved = { text: m[2], done: m[1].toLowerCase() === "x" }; return false; }
      return true;
    });
  if (!moved) return false;
  await vault.write(`Todos/${fromDate}.md`, lines.join("\n").trimEnd(), false);
  await vault.appendEntry(
    `Todos/${toDate}.md`,
    `# Tasks — ${toDate}\n\n`,
    `- [${(moved as { text: string; done: boolean }).done ? "x" : " "}] ${(moved as { text: string; done: boolean }).text}`
  );
  return true;
}

export async function markDone(
  vault: VaultAdapter,
  date: string,
  which: number[] | "all" | "none",
  undo = false
): Promise<{ ok: boolean; done: number; total: number; tasks: Task[] } | null> {
  const f = await vault.read(`Todos/${date}.md`);
  if (!f) return null;
  let n = 0;
  const lines = f.content
    .split("\n")
    .filter(l => !l.startsWith("**Result:**"))
    .map(l => {
      const m = l.match(TASK_LINE);
      if (!m) return l;
      n++;
      const wasDone = m[1].toLowerCase() === "x";
      const done = which === "all" ? true : which === "none" ? false : undo ? wasDone && !which.includes(n) : wasDone || which.includes(n);
      return `- [${done ? "x" : " "}] ${m[2]}`;
    });
  const tasks = parseTasks(lines.join("\n"));
  if (!tasks.length) return null;
  const done = tasks.filter(t => t.done).length;
  const body = lines.join("\n").trimEnd() + `\n\n**Result:** ${done}/${tasks.length} done (${Math.round((done / tasks.length) * 100)}%)`;
  const ok = await vault.write(`Todos/${date}.md`, body, false);
  return { ok, done, total: tasks.length, tasks };
}