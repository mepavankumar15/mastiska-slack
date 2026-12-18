// ── GithubVaultAdapter ───────────────────────────────────────────────
// Same GitHub Contents API calls Mastiska always used — the only
// change is that the token/owner/repo come from the signed-in user's
// own connection instead of shared environment variables, and the
// tarball snapshot cache lives per-instance instead of in one global.

import { gunzipSync } from "zlib";
import type { VaultAdapter, VaultFile } from "./adapter";
import { pool } from "../db";
import { encrypt, decryptOrNull } from "../lib/crypto";

const CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || "";

// Shared across every request for the same repo — a fresh
// GithubVaultAdapter is constructed per request (auth.ts), so a
// per-instance cache was never actually reused and every page load was
// paying for a live GitHub API round trip per file, every time. Keying
// this at module level means the second request within the TTL (even
// from a different route, even a different browser tab) is instant.
const sharedSnapCache = new Map<string, { at: number; files: Map<string, string> }>();

const BOOTSTRAP_FILES: Record<string, string> = {
  "Todos/.gitkeep": "# Mastiska vault\n\nThis folder holds your daily task lists.\n",
  "Notes/.gitkeep": "# Notes\n\nQuick notes land here, one file per day.\n",
  "Gym/.gitkeep": "# Gym\n\nWorkout logs land here, one file per day.\n",
  "Expenses/.gitkeep": "# Expenses\n\nOne file per month, one line per expense.\n",
  "Habits/.gitkeep": "# Habits\n\nOne file per month, one line per habit log.\n",
  "Ideas/content-ideas.md": "# Content Ideas\n\n",
  "Ideas/project-ideas.md": "# Project Ideas\n\n",
  "Links/reading-list.md": "# Reading List\n\n",
  "Reminders/reminders.md": "# Reminders\n\n",
};

export class GithubVaultAdapter implements VaultAdapter {
  // Guards against every concurrent request independently trying to
  // refresh the same dead token at once (which would burn through the
  // refresh token, since GitHub rotates it on every use).
  private refreshing: Promise<boolean> | null = null;

  constructor(
    private token: string,
    private owner: string,
    private repo: string,
    // Optional: lets this adapter silently renew an expired access
    // token instead of failing. Both are required for refresh to work.
    private refreshToken?: string | null,
    private userId?: number | null
  ) {}

  private url(path: string): string {
    return `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${path}`;
  }
  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `token ${this.token}`,
      Accept: "application/vnd.github.v3+json",
      ...extra,
    };
  }

  // Wraps a GitHub API call: on a 401 "Bad credentials" (a dead/expired
  // access token), tries to silently renew it once via the refresh
  // token and retries the same request, instead of surfacing the 401.
  private async request(url: string, init: Record<string, any> = {}): Promise<Response> {
    const res = await fetch(url, { ...init, headers: this.headers(init.headers) });
    if (res.status !== 401) return res;
    const body = await res.clone().text().catch(() => "");
    if (!body.includes("Bad credentials")) return res;
    const renewed = await this.ensureFreshToken();
    if (!renewed) return res;
    return fetch(url, { ...init, headers: this.headers(init.headers) });
  }

  private async ensureFreshToken(): Promise<boolean> {
    if (!this.refreshing) this.refreshing = this.refreshAccessToken();
    const ok = await this.refreshing;
    this.refreshing = null;
    return ok;
  }

  private async refreshAccessToken(): Promise<boolean> {
    if (!this.refreshToken || !this.userId || !CLIENT_ID || !CLIENT_SECRET) return false;
    try {
      const r = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: this.refreshToken,
        }),
      });
      const data: any = await r.json();
      if (!data.access_token) {
        console.error(`[vault:${this.owner}/${this.repo}] token refresh failed — ${JSON.stringify(data).slice(0, 300)}`);
        return false;
      }
      this.token = data.access_token;
      if (data.refresh_token) this.refreshToken = data.refresh_token;
      const expiresAt = data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000) : null;
      await pool.query(
        "UPDATE users SET github_token = $1, github_refresh_token = $2, github_token_expires_at = $3 WHERE id = $4",
        [encrypt(this.token), data.refresh_token ? encrypt(data.refresh_token) : null, expiresAt, this.userId]
      );
      console.log(`[vault:${this.owner}/${this.repo}] renewed expired GitHub token`);
      return true;
    } catch (e) {
      console.error(`[vault:${this.owner}/${this.repo}] token refresh error:`, e);
      return false;
    }
  }

  // Debug fingerprint only — never the full secret — so we can tell a
  // corrupted/garbled token apart from a correctly-formatted one that
  // GitHub has genuinely revoked.
  private fingerprint(): string {
    const t = this.token || "";
    return `len=${t.length} starts="${t.slice(0, 4)}" ends="${t.slice(-4)}" hasRefresh=${!!this.refreshToken} userId=${this.userId ?? "none"}`;
  }

  async read(path: string): Promise<VaultFile | null> {
    const res = await this.request(this.url(path));
    if (!res.ok) {
      if (res.status !== 404) {
        const body = await res.text().catch(() => "");
        console.error(`[vault:${this.owner}/${this.repo}] READ ${res.status} ${path} — ${body.slice(0, 300)} — token[${this.fingerprint()}]`);
      }
      return null;
    }
    const data: any = await res.json();
    return { content: Buffer.from(data.content, "base64").toString("utf-8"), sha: data.sha };
  }

  async write(path: string, newLines: string, append = true): Promise<boolean> {
    const existing = await this.read(path);
    const body = append && existing ? existing.content.trimEnd() + "\n" + newLines + "\n" : newLines + "\n";
    const res = await this.request(this.url(path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: `Mastiska: update ${path}`,
        content: Buffer.from(body).toString("base64"),
        sha: existing?.sha,
      }),
    });
    if (res.ok) {
      sharedSnapCache.delete(`${this.owner}/${this.repo}`); // vault changed → drop the cached snapshot
    } else {
      const errBody = await res.text().catch(() => "");
      console.error(`[vault:${this.owner}/${this.repo}] WRITE ${res.status} ${path} — ${errBody.slice(0, 300)} — token[${this.fingerprint()}]`);
    }
    return res.ok;
  }

  async appendEntry(path: string, header: string, entry: string): Promise<boolean> {
    const existing = await this.read(path);
    return this.write(path, existing ? entry : header + entry, !!existing);
  }

  async loadAll(maxAgeMs = 30_000): Promise<Map<string, string>> {
    const key = `${this.owner}/${this.repo}`;
    const cached = sharedSnapCache.get(key);
    if (cached && Date.now() - cached.at < maxAgeMs) return cached.files;
    const res = await this.request(`https://api.github.com/repos/${this.owner}/${this.repo}/tarball`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`GitHub tarball ${res.status}`);
    const files = parseTar(gunzipSync(Buffer.from(await res.arrayBuffer())));
    sharedSnapCache.set(key, { at: Date.now(), files });
    return files;
  }

  /** Read a single file from the cached vault snapshot instead of a
   *  live GitHub API call — for read-only routes (GET) where data a
   *  few seconds old is fine. Falls back to a live read() on a cache
   *  miss (e.g. the very first request for this repo). */
  async readCached(path: string, maxAgeMs = 30_000): Promise<VaultFile | null> {
    const files = await this.loadAll(maxAgeMs);
    const content = files.get(path);
    return content !== undefined ? { content, sha: "" } : null;
  }

  async isBootstrapped(): Promise<boolean> {
    return (await this.read("Reminders/reminders.md")) !== null;
  }

  async bootstrap(): Promise<void> {
    for (const [path, content] of Object.entries(BOOTSTRAP_FILES)) {
      const existing = await this.read(path);
      if (!existing) await this.write(path, content.trimEnd(), false);
    }
  }
}

// Same minimal tar parser Mastiska always used, lifted unchanged —
// it only needs to pull out .md file contents from a GitHub tarball.
function parseTar(buf: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let off = 0;
  let nextName: string | null = null;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every(b => b === 0)) break;
    const str = (s: number, e: number) => header.toString("utf8", s, e).replace(/\0[\s\S]*$/, "");
    let name = str(0, 100);
    const prefix = str(345, 500);
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(str(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(header[156]);
    off += 512;
    const data = buf.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type === "x") {
      const m = data.toString("utf8").match(/\d+ path=([^\n]+)\n/);
      if (m) nextName = m[1];
      continue;
    }
    if (type === "g") continue;
    const full = nextName ?? name;
    nextName = null;
    if ((type === "0" || type === "\0") && full.endsWith(".md")) {
      const path = full.split("/").slice(1).join("/");
      if (path && !path.split("/").some(seg => seg.startsWith("."))) files.set(path, data.toString("utf8"));
    }
  }
  return files;
}