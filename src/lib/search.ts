// ── Vault-wide search ─────────────────────────────────────────────
import type { VaultAdapter } from "../vault/adapter";

export async function findInVault(vault: VaultAdapter, query: string): Promise<string> {
  const files = await vault.loadAll(0);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const dateOf = (p: string) => p.match(/\d{4}-\d{2}(-\d{2})?/)?.[0] ?? "";
  const paths = [...files.keys()].sort((a, b) => dateOf(b).localeCompare(dateOf(a)) || a.localeCompare(b));
  const hits: { path: string; line: string }[] = [];
  for (const p of paths) {
    for (const line of files.get(p)!.split("\n")) {
      const t = line.trim();
      if (t && words.every(w => t.toLowerCase().includes(w))) hits.push({ path: p, line: t });
    }
  }
  if (!hits.length) return `No results for "${query}". Try fewer or different words.`;
  const shown = hits.slice(0, 15).map(h => `${h.path} — ${h.line.length > 180 ? h.line.slice(0, 180) + "…" : h.line}`);
  return `${hits.length} match${hits.length > 1 ? "es" : ""} for "${query}"${hits.length > 15 ? " (showing newest 15)" : ""}\n\n${shown.join("\n")}`;
}
