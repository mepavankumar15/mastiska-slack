// ── Auto-categorize an expense note ──────────────────────────────────
// A small, cheap AI call — not vault-backed, just classifies free text
// into one of the app's existing fixed categories so the person isn't
// stuck manually picking "Food" every time they type "Swiggy order".
import { askAI } from "./ai";

export const EXPENSE_CATEGORIES = ["food", "transport", "shopping", "health", "entertainment", "bills", "gym", "other"] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export async function suggestCategory(
  apiKey: string,
  model: string,
  note: string,
  baseUrl?: string
): Promise<ExpenseCategory | null> {
  const text = note.trim();
  if (!text) return null;
  try {
    const out = await askAI(
      apiKey,
      model,
      `Classify this expense note into exactly one of these categories: ${EXPENSE_CATEGORIES.join(", ")}. Reply with ONLY that single category word in lowercase — no punctuation, no explanation.`,
      text,
      baseUrl
    );
    const guess = out.trim().toLowerCase().replace(/[^a-z]/g, "");
    return (EXPENSE_CATEGORIES as readonly string[]).includes(guess) ? (guess as ExpenseCategory) : null;
  } catch {
    return null;
  }
}