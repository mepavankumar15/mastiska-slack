// ── Accounts: signup, login, session, per-request vault + AI key ──────
import { Router, Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool, UserRow } from "./db";
import { encrypt, decrypt, decryptOrNull } from "./lib/crypto";
import { GithubVaultAdapter } from "./vault/github";
import { GoogleVaultAdapter } from "./vault/google";
import type { VaultAdapter } from "./vault/adapter";
import { DEFAULT_AI_BASE_URL } from "./lib/ai";

const JWT_SECRET = process.env.JWT_SECRET || "";
const COOKIE_NAME = "mastiska_session";
const isProd = process.env.NODE_ENV === "production";

if (!JWT_SECRET) {
  console.warn("⚠️  JWT_SECRET is not set — sessions cannot be signed safely until it is.");
}

// Augment Express's Request so routes can read req.user / req.vault.
declare global {
  namespace Express {
    interface Request {
      user?: UserRow;
      vault?: VaultAdapter;
      groqKey?: string;
      groqModel?: string;
      aiBaseUrl?: string;
    }
  }
}

// A tiny allowlist, not a real roles system — exactly enough to let you
// (the app's owner) comp a Plus plan to an account without touching SQL.
// Set ADMIN_EMAILS on Render to a comma-separated list of emails.
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || "").split(",").map(e => e.trim().toLowerCase()).filter(Boolean)
);
export function isAdmin(user: Pick<UserRow, "email">): boolean {
  return ADMIN_EMAILS.has(user.email.toLowerCase());
}

function signToken(userId: number): string {
  return jwt.sign({ uid: userId }, JWT_SECRET, { expiresIn: "30d" });
}

function setSessionCookie(res: Response, token: string) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    maxAge: 30 * 24 * 3600 * 1000,
  });
}

async function findUserById(id: number): Promise<UserRow | null> {
  const r = await pool.query("SELECT * FROM users WHERE id = $1", [id]);
  return r.rows[0] ?? null;
}

// ── Middleware: verifies the session, loads the user + their vault ──
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = req.cookies?.[COOKIE_NAME];
    if (!token) { res.status(401).json({ error: "Not signed in" }); return; }
    const { uid } = jwt.verify(token, JWT_SECRET) as { uid: number };
    const user = await findUserById(uid);
    if (!user) { res.status(401).json({ error: "Not signed in" }); return; }

    req.user = user;
    req.groqKey = decryptOrNull(user.groq_api_key) ?? undefined;
    req.groqModel = user.groq_model;
    req.aiBaseUrl = user.ai_base_url || DEFAULT_AI_BASE_URL;

    // Build whichever vault the account has active. If the active
    // provider's connection is somehow gone (disconnected elsewhere),
    // fall back to the other one rather than leaving req.vault unset.
    const useGoogle = user.vault_provider === "google" && user.google_token && user.google_folder_id;
    const useGithub = !useGoogle && user.github_token && user.github_owner && user.github_repo;
    if (useGoogle) {
      req.vault = new GoogleVaultAdapter(
        decrypt(user.google_token!),
        user.google_folder_id!,
        decryptOrNull(user.google_refresh_token),
        user.id
      );
    } else if (useGithub) {
      req.vault = new GithubVaultAdapter(
        decrypt(user.github_token!),
        user.github_owner!,
        user.github_repo!,
        decryptOrNull(user.github_refresh_token),
        user.id
      );
    } else if (user.google_token && user.google_folder_id) {
      req.vault = new GoogleVaultAdapter(
        decrypt(user.google_token),
        user.google_folder_id,
        decryptOrNull(user.google_refresh_token),
        user.id
      );
    }
    next();
  } catch {
    res.status(401).json({ error: "Not signed in" });
  }
}

// Like requireAuth, but also requires a connected vault — most of the
// app's data routes need this; onboarding routes only need requireAuth.
export async function requireVault(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.vault) { res.status(409).json({ error: "Connect a vault (GitHub or Google Drive) first" }); return; }
  next();
}

export const authRouter = Router();

authRouter.post("/signup", async (req, res) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password || String(password).length < 8) {
      res.status(400).json({ error: "Email and an 8+ character password are required" });
      return;
    }
    const hash = await bcrypt.hash(String(password), 12);
    const r = await pool.query(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id",
      [String(email).trim().toLowerCase(), hash]
    );
    setSessionCookie(res, signToken(r.rows[0].id));
    res.json({ ok: true });
  } catch (e: any) {
    if (e.code === "23505") res.status(409).json({ error: "An account with that email already exists" });
    else res.status(500).json({ error: "Could not create account" });
  }
});

authRouter.post("/login", async (req, res) => {
  const { email, password } = req.body ?? {};
  const r = await pool.query("SELECT * FROM users WHERE email = $1", [String(email || "").trim().toLowerCase()]);
  const user: UserRow | undefined = r.rows[0];
  if (!user || !(await bcrypt.compare(String(password || ""), user.password_hash))) {
    res.status(401).json({ error: "Wrong email or password" });
    return;
  }
  setSessionCookie(res, signToken(user.id));
  res.json({ ok: true });
});

authRouter.post("/logout", (_req, res) => {
  res.clearCookie(COOKIE_NAME);
  res.json({ ok: true });
});

authRouter.get("/me", requireAuth, (req, res) => {
  const u = req.user!;
  res.json({
    email: u.email,
    name: u.name,
    memberSince: u.created_at,
    githubConnected: !!u.github_token,                              // authorized GitHub at all
    repoSelected: !!(u.github_owner && u.github_repo),               // picked/created a vault repo
    githubRepo: u.github_owner && u.github_repo ? `${u.github_owner}/${u.github_repo}` : null,
    githubConnectedAt: u.github_connected_at,
    googleConnected: !!(u.google_token && u.google_folder_id),
    googleConnectedAt: u.google_connected_at,
    vaultProvider: u.vault_provider,
    aiKeySet: !!u.groq_api_key,
    aiBaseUrl: u.ai_base_url || DEFAULT_AI_BASE_URL,
    aiModel: u.groq_model,
    vaultReady: u.vault_ready,
    onboarded: u.onboarded,
    plan: u.plan,
    planInterval: u.plan_interval,
    planRenewsAt: u.plan_renews_at,
    isAdmin: isAdmin(u),
  });
});

// Save (or replace) the user's own AI API key. Never echoed back.
authRouter.post("/settings/name", requireAuth, async (req, res) => {
  const name = String(req.body?.name ?? "").trim().slice(0, 60);
  if (!name) { res.status(400).json({ error: "Enter a name" }); return; }
  await pool.query("UPDATE users SET name = $1 WHERE id = $2", [name, req.user!.id]);
  res.json({ ok: true, name });
});

// Marks the first-run welcome dashboard as seen, so it never shows again
// for this account (persisted server-side — not per-browser).
authRouter.post("/onboarded", requireAuth, async (req, res) => {
  await pool.query("UPDATE users SET onboarded = true WHERE id = $1", [req.user!.id]);
  res.json({ ok: true });
});

authRouter.post("/settings/ai-key", requireAuth, async (req, res) => {
  const { apiKey, baseUrl, model } = req.body ?? {};
  if (!apiKey || String(apiKey).length < 10) { res.status(400).json({ error: "Enter a valid API key" }); return; }
  // An empty/omitted baseUrl means "use the Groq default" — stored as
  // NULL, not the literal default string, so a future default change
  // doesn't strand anyone who picked "Groq" on an old URL.
  const cleanBaseUrl = baseUrl && String(baseUrl).trim() && String(baseUrl).trim() !== DEFAULT_AI_BASE_URL
    ? String(baseUrl).trim().replace(/\/+$/, "")
    : null;
  await pool.query(
    "UPDATE users SET groq_api_key = $1, ai_base_url = $2, groq_model = COALESCE($3, groq_model) WHERE id = $4",
    [encrypt(String(apiKey)), cleanBaseUrl, model ? String(model).trim().slice(0, 100) : null, req.user!.id]
  );
  res.json({ ok: true });
});

authRouter.delete("/settings/ai-key", requireAuth, async (req, res) => {
  await pool.query("UPDATE users SET groq_api_key = NULL, ai_base_url = NULL WHERE id = $1", [req.user!.id]);
  res.json({ ok: true });
});