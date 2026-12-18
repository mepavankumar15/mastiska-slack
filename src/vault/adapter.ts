// ── VaultAdapter ─────────────────────────────────────────────────────
// Generic interface for "wherever a user's notes actually live". Today
// only GithubVaultAdapter exists (Obsidian + GitHub, matching how
// Mastiska always worked), but every route talks to this interface,
// not to GitHub directly — so a future DatabaseVaultAdapter or
// NotionVaultAdapter can be dropped in without touching route code.

export interface VaultFile {
  content: string;
  sha: string;
}

export interface VaultAdapter {
  /** Read one file. Returns null if it doesn't exist. */
  read(path: string): Promise<VaultFile | null>;

  /** Read one file from a short-lived cached snapshot of the whole
   *  vault instead of a live round trip — for GET routes where data a
   *  few seconds old is fine. Optional: adapters that don't implement
   *  it fall back to read(). */
  readCached?(path: string, maxAgeMs?: number): Promise<VaultFile | null>;

  /** Overwrite (or create) a file. If `append` is true and the file
   *  already exists, `newLines` is added after its current content
   *  instead of replacing it. Returns false if the write failed. */
  write(path: string, newLines: string, append?: boolean): Promise<boolean>;

  /** Append an entry to a file, creating it with `header` the first time. */
  appendEntry(path: string, header: string, entry: string): Promise<boolean>;

  /** Load every markdown file in the vault, for search/review features.
   *  `maxAgeMs` allows an adapter to serve a short-lived cached snapshot. */
  loadAll(maxAgeMs?: number): Promise<Map<string, string>>;

  /** True once the standard folder structure (Todos/, Notes/, Gym/, …)
   *  has been created in a brand-new vault. */
  isBootstrapped(): Promise<boolean>;

  /** Create the starting folder structure for a brand-new vault. Safe
   *  to call more than once — skips files that already exist. */
  bootstrap(): Promise<void>;
}