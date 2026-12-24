// ── "Ask your vault" — real Q&A over the user's own data ────────────
// Unlike Search (exact substring matching), this hands a chunk of the
// vault's actual content to the user's own AI key and lets it answer
// in plain language. Bounded by a character budget so the prompt
// doesn't grow unbounded as a vault accumulates years of files.
import type { VaultAdapter } from "../vault/adapter";
import { askAI } from "./ai";

const MAX_CORPUS_CHARS = 24_000;

export async function askVault(
  vault: VaultAdapter,
  apiKey: string,
  model: string,
  question: string,
  baseUrl?: string
): Promise<string> {
  const files = await vault.loadAll(30_000);
  // Sort folders/dates descending so the budget is spent on the most
  // recent content first (e.g. this month's Todos before last year's).
  const paths = [...files.keys()].sort((a, b) => b.localeCompare(a));

  let corpus = "";
  for (const p of paths) {
    const content = (files.get(p) ?? "").trim();
    if (!content) continue;
    const block = `### ${p}\n${content}\n\n`;
    if (corpus.length + block.length > MAX_CORPUS_CHARS) continue;
    corpus += block;
  }

  if (!corpus.trim()) {
    return "There's nothing in your vault yet to answer from — add a few tasks, notes or expenses first.";
  }

  return askAI(
    apiKey,
    model,
    "You are answering a question about the user's own personal data — tasks, notes, gym logs, expenses, habits, reminders, ideas and saved links — shown below as markdown files from their vault. Answer ONLY using this data. If the answer isn't in it, say so plainly rather than guessing or making something up. Be concise and specific — use real numbers, dates and names from the data when relevant. Plain text, no markdown formatting. Keep it under 150 words unless the question genuinely needs a list.",
    `VAULT DATA:\n\n${corpus}\n\nQUESTION: ${question}`,
    baseUrl
  );
}