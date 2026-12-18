// ── Expenses (Expenses/YYYY-MM.md) ───────────────────────────────────
import type { VaultAdapter } from "../vault/adapter";

export type Expense = { date: string; amount: number; cat: string; note: string };
const EXP_LINE = /^- (\d{4}-\d{2}-\d{2}) \| ([\d.]+) \| ([^|]*) \| ?(.*)$/;

export function parseExpenses(content: string): Expense[] {
  const out: Expense[] = [];
  for (const line of content.split("\n")) {
    const m = line.match(EXP_LINE);
    if (m) out.push({ date: m[1], amount: parseFloat(m[2]), cat: m[3].trim() || "misc", note: m[4] });
  }
  return out;
}

export async function loadExpenses(vault: VaultAdapter, months: string[]): Promise<Expense[]> {
  const files = await Promise.all(
    months.map(m => (vault.readCached ? vault.readCached(`Expenses/${m}.md`) : vault.read(`Expenses/${m}.md`)))
  );
  const all: Expense[] = [];
  for (const f of files) if (f) all.push(...parseExpenses(f.content));
  return all;
}

export function byCategoryText(exps: Expense[]): string {
  const totals = new Map<string, number>();
  exps.forEach(e => totals.set(e.cat, (totals.get(e.cat) ?? 0) + e.amount));
  const total = exps.reduce((s, e) => s + e.amount, 0);
  const rows = [...totals.entries()].sort((a, b) => b[1] - a[1])
    .map(([c, v]) => `- ${c}: ₹${Math.round(v)} (${Math.round((v / (total || 1)) * 100)}%)`);
  return `${rows.join("\n")}\nTotal: ₹${Math.round(total)} - ${exps.length} entr${exps.length === 1 ? "y" : "ies"}`;
}