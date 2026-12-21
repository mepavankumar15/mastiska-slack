// ── GoogleVaultAdapter ───────────────────────────────────────────────
// An alternative to GithubVaultAdapter for users who'd rather not deal
// with repos — storage lives in one private folder in the user's own
// Google Drive, created with the `drive.file` scope (the app can only
// ever see files it created itself, nothing else in their Drive).
//
// Drive has no "read by path" API like GitHub's Contents API — only
// read-by-file-id — so this adapter keeps a small in-memory map from
// path ("Todos/2026-01-01.md") to Drive file id, resolving/creating
// folders and files on first use. Every vault path Mastiska uses is
// exactly "TopFolder/filename.md" (one folder, one file), so the
// lookup is at most one folder listing + one file listing deep.

import type { VaultAdapter, VaultFile } from "./adapter";
import { pool } from "../db";
import { encrypt } from "../lib/crypto";

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files";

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

export class GoogleVaultAdapter implements VaultAdapter {
  private refreshing: Promise<boolean> | null = null;
  private folderIds = new Map<string, string>(); // folder name -> Drive id, under rootFolderId
  private fileIds = new Map<string, string>(); // "Folder/name.md" -> Drive id

  constructor(
    private token: string,
    private rootFolderId: string,
    private refreshToken?: string | null,
    private userId?: number | null
  ) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  private async request(url: string, init: Record<string, any> = {}): Promise<Response> {
    const res = await fetch(url, { ...init, headers: this.headers(init.headers) });
    if (res.status !== 401) return res;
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
      const r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: this.refreshToken,
        }),
      });
      const data: any = await r.json();
      if (!data.access_token) {
        console.error(`[vault:google:${this.userId}] token refresh failed — ${JSON.stringify(data).slice(0, 300)}`);
        return false;
      }
      this.token = data.access_token;
      const expiresAt = data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000) : null;
      await pool.query(
        "UPDATE users SET google_token = $1, google_token_expires_at = $2 WHERE id = $3",
        [encrypt(this.token), expiresAt, this.userId]
      );
      return true;
    } catch (e) {
      console.error(`[vault:google:${this.userId}] token refresh error:`, e);
      return false;
    }
  }

  // Finds a child by exact name under a parent, creating it (as a
  // folder) if `createFolderIfMissing` is set and it doesn't exist.
  private async findChild(parentId: string, name: string, mimeType?: string): Promise<string | null> {
    const q = encodeURIComponent(
      `'${parentId}' in parents and name='${name.replace(/'/g, "\\'")}' and trashed=false`
    );
    const r = await this.request(`${API}?q=${q}&fields=files(id,name)&pageSize=1`);
    if (!r.ok) return null;
    const data: any = await r.json();
    return data.files?.[0]?.id ?? null;
  }

  private async ensureFolder(name: string): Promise<string> {
    const cached = this.folderIds.get(name);
    if (cached) return cached;
    let id = await this.findChild(this.rootFolderId, name);
    if (!id) {
      const r = await this.request(API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [this.rootFolderId] }),
      });
      const data: any = await r.json();
      id = data.id;
    }
    if (id) this.folderIds.set(name, id);
    return id!;
  }

  private splitPath(path: string): [string, string] {
    const i = path.indexOf("/");
    return i === -1 ? ["", path] : [path.slice(0, i), path.slice(i + 1)];
  }

  private async findFile(path: string): Promise<string | null> {
    const cached = this.fileIds.get(path);
    if (cached) return cached;
    const [folder, name] = this.splitPath(path);
    const folderId = folder ? await this.ensureFolder(folder) : this.rootFolderId;
    const id = await this.findChild(folderId, name);
    if (id) this.fileIds.set(path, id);
    return id;
  }

  async read(path: string): Promise<VaultFile | null> {
    const id = await this.findFile(path);
    if (!id) return null;
    const r = await this.request(`${API}/${id}?alt=media`);
    if (!r.ok) {
      if (r.status !== 404) console.error(`[vault:google] READ ${r.status} ${path}`);
      return null;
    }
    return { content: await r.text(), sha: id };
  }

  async write(path: string, newLines: string, append = true): Promise<boolean> {
    const existing = append ? await this.read(path) : null;
    const body = existing ? existing.content.trimEnd() + "\n" + newLines + "\n" : newLines + "\n";
    const existingId = this.fileIds.get(path) ?? (await this.findFile(path));

    let ok = false;
    if (existingId) {
      const r = await this.request(`${UPLOAD_API}/${existingId}?uploadType=media`, {
        method: "PATCH",
        headers: { "Content-Type": "text/markdown" },
        body,
      });
      ok = r.ok;
      if (!ok) console.error(`[vault:google] WRITE(update) ${r.status} ${path}`);
    } else {
      const [folder, name] = this.splitPath(path);
      const folderId = folder ? await this.ensureFolder(folder) : this.rootFolderId;
      const boundary = "mastiska" + Math.random().toString(36).slice(2);
      const metadata = JSON.stringify({ name, parents: [folderId], mimeType: "text/markdown" });
      const multipartBody =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: text/markdown\r\n\r\n${body}\r\n--${boundary}--`;
      const r = await this.request(`${UPLOAD_API}?uploadType=multipart`, {
        method: "POST",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body: multipartBody,
      });
      ok = r.ok;
      if (ok) {
        const data: any = await r.json();
        this.fileIds.set(path, data.id);
      } else {
        console.error(`[vault:google] WRITE(create) ${r.status} ${path}`);
      }
    }
    if (ok) sharedSnapCache.delete(this.rootFolderId);
    return ok;
  }

  async appendEntry(path: string, header: string, entry: string): Promise<boolean> {
    const existing = await this.read(path);
    return this.write(path, existing ? entry : header + entry, !!existing);
  }

  async loadAll(maxAgeMs = 30_000): Promise<Map<string, string>> {
    const cached = sharedSnapCache.get(this.rootFolderId);
    if (cached && Date.now() - cached.at < maxAgeMs) return cached.files;

    const files = new Map<string, string>();
    const foldersR = await this.request(
      `${API}?q=${encodeURIComponent(`'${this.rootFolderId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`)}&fields=files(id,name)&pageSize=100`
    );
    if (!foldersR.ok) throw new Error(`Drive folder list ${foldersR.status}`);
    const folders: any[] = ((await foldersR.json()) as any).files ?? [];

    for (const folder of folders) {
      this.folderIds.set(folder.name, folder.id);
      const filesR = await this.request(
        `${API}?q=${encodeURIComponent(`'${folder.id}' in parents and trashed=false`)}&fields=files(id,name,mimeType)&pageSize=200`
      );
      if (!filesR.ok) continue;
      const children: any[] = ((await filesR.json()) as any).files ?? [];
      for (const f of children) {
        if (!f.name.endsWith(".md")) continue;
        const path = `${folder.name}/${f.name}`;
        this.fileIds.set(path, f.id);
        const contentR = await this.request(`${API}/${f.id}?alt=media`);
        if (contentR.ok) files.set(path, await contentR.text());
      }
    }
    sharedSnapCache.set(this.rootFolderId, { at: Date.now(), files });
    return files;
  }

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