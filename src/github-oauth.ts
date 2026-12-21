// ── "Connect GitHub" flow ────────────────────────────────────────────
// Lets a signed-in user authorize a GitHub OAuth App instead of pasting
// a raw Personal Access Token. Needs a free GitHub OAuth App — see
// the setup note this file's companion docs mention: create one at
// https://github.com/settings/applications/new with callback URL
// <your-site>/api/github/callback, then set GITHUB_CLIENT_ID and
// GITHUB_CLIENT_SECRET in the environment.

import { Router } from "express";
import { randomBytes } from "crypto";
import { pool } from "./db";
import { encrypt, decrypt, decryptOrNull } from "./lib/crypto";
import { GithubVaultAdapter } from "./vault/github";
import { requireAuth } from "./auth";

const CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || "";
const SITE_URL = process.env.SITE_URL || "http://localhost:8000";

export const githubOAuthRouter = Router();

// Step 1: send the user to GitHub to authorize.
githubOAuthRouter.get("/connect", requireAuth, async (req, res) => {
  if (!CLIENT_ID) { res.status(500).send("GitHub OAuth isn't configured yet (missing GITHUB_CLIENT_ID)."); return; }
  const state = randomBytes(24).toString("hex");
  await pool.query("INSERT INTO oauth_state (state, user_id) VALUES ($1, $2)", [state, req.user!.id]);
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: `${SITE_URL}/api/github/callback`,
    scope: "repo",
    state,
  });
  res.redirect(`https://github.com/login/oauth/authorize?${params}`);
});

// Step 2: GitHub redirects back here with a code + our state.
githubOAuthRouter.get("/callback", async (req, res) => {
  try {
    const { code, state } = req.query as { code?: string; state?: string };
    if (!code || !state) { res.status(400).send("Missing code or state."); return; }

    const stateRow = await pool.query("SELECT user_id FROM oauth_state WHERE state = $1", [state]);
    if (!stateRow.rows[0]) { res.status(400).send("This authorization link expired. Please try connecting again."); return; }
    const userId = stateRow.rows[0].user_id as number;
    await pool.query("DELETE FROM oauth_state WHERE state = $1", [state]);

    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code }),
    });
    const tokenData: any = await tokenRes.json();
    if (!tokenData.access_token) { res.status(400).send("GitHub didn't return a token. Please try again."); return; }

    // Debug: fingerprint only (never the full secret) + which fields
    // GitHub's exchange actually returned, so we can tell whether this
    // is a classic OAuth App token (no expiry, no refresh_token — the
    // common case) or a GitHub App user token (has both).
    const tok = String(tokenData.access_token);
    console.log(
      `[github-oauth] exchanged code for token — len=${tok.length} starts="${tok.slice(0, 4)}" ends="${tok.slice(-4)}" ` +
      `fields=${Object.keys(tokenData).join(",")} hasRefresh=${!!tokenData.refresh_token} expiresIn=${tokenData.expires_in ?? "none"}`
    );

    // If this OAuth App has "expiring user authorization tokens" turned
    // on, GitHub also hands back a refresh_token + expires_in (seconds).
    // Store both so the vault adapter can silently renew the access
    // token instead of failing with "Bad credentials" a few hours later.
    const expiresAt = tokenData.expires_in ? new Date(Date.now() + Number(tokenData.expires_in) * 1000) : null;
    await pool.query(
      "UPDATE users SET github_token = $1, github_refresh_token = $2, github_token_expires_at = $3 WHERE id = $4",
      [
        encrypt(tokenData.access_token),
        tokenData.refresh_token ? encrypt(tokenData.refresh_token) : null,
        expiresAt,
        userId,
      ]
    );
    // Send them to the in-app repo picker, not back to GitHub's own UI.
    res.redirect("/?onboarding=pick-repo");
  } catch (e) {
    console.error("[github-oauth] callback error:", e);
    res.status(500).send("Something went wrong connecting GitHub. Please try again.");
  }
});

// Step 3: list the repos they can pick as their vault.
githubOAuthRouter.get("/repos", requireAuth, async (req, res) => {
  const user = req.user!;
  if (!user.github_token) { res.status(409).json({ error: "Connect GitHub first" }); return; }
  const token = decrypt(user.github_token);
  const r = await fetch("https://api.github.com/user/repos?per_page=100&sort=updated", {
    headers: { Authorization: `token ${token}`, Accept: "application/vnd.github.v3+json" },
  });
  if (!r.ok) { res.status(502).json({ error: "Couldn't load your GitHub repos" }); return; }
  const repos = (await r.json()) as any[];
  res.json({
    repos: repos.map(x => ({ owner: x.owner.login, name: x.name, private: x.private, fullName: x.full_name })),
  });
});

// Step 3b: create a brand-new private repo to use as the vault, for
// anyone who doesn't already have an Obsidian vault repo on GitHub.
githubOAuthRouter.post("/repos/create", requireAuth, async (req, res) => {
  const user = req.user!;
  if (!user.github_token) { res.status(409).json({ error: "Connect GitHub first" }); return; }
  const name = String(req.body?.name || "mastiska-vault").replace(/[^a-zA-Z0-9._-]/g, "-");
  const token = decrypt(user.github_token);
  const r = await fetch("https://api.github.com/user/repos", {
    method: "POST",
    headers: { Authorization: `token ${token}`, Accept: "application/vnd.github.v3+json", "Content-Type": "application/json" },
    body: JSON.stringify({ name, private: true, auto_init: true, description: "My Mastiska vault" }),
  });
  if (!r.ok) { const e: any = await r.json().catch(() => ({})); res.status(409).json({ error: e.message || "Couldn't create that repo" }); return; }
  const data: any = await r.json();
  res.json({ owner: data.owner.login, name: data.name });
});

// Step 4: user picks (or just-created) repo becomes their vault.
githubOAuthRouter.post("/select-repo", requireAuth, async (req, res) => {
  const user = req.user!;
  const { owner, name } = req.body ?? {};
  if (!owner || !name) { res.status(400).json({ error: "owner and name are required" }); return; }
  if (!user.github_token) { res.status(409).json({ error: "Connect GitHub first" }); return; }

  await pool.query(
    "UPDATE users SET github_owner = $1, github_repo = $2, github_connected_at = now() WHERE id = $3",
    [owner, name, user.id]
  );

  try {
    const vault = new GithubVaultAdapter(
      decrypt(user.github_token),
      owner,
      name,
      decryptOrNull(user.github_refresh_token),
      user.id
    );
    await vault.bootstrap();
    await pool.query("UPDATE users SET vault_ready = true WHERE id = $1", [user.id]);
  } catch (e) {
    console.error("[github-oauth] bootstrap failed:", e);
    res.json({ ok: true, bootstrapped: false, warning: "Connected, but couldn't set up starter folders. They'll be created the first time you add something." });
    return;
  }
  res.json({ ok: true, bootstrapped: true });
});

// Disconnect — keeps the account, drops the vault link. Falls back to
// Google Drive as the active provider if that's still connected.
githubOAuthRouter.post("/disconnect", requireAuth, async (req, res) => {
  const user = req.user!;
  const fallback = user.google_token && user.google_folder_id ? "google" : "github";
  await pool.query(
    `UPDATE users SET github_token = NULL, github_refresh_token = NULL, github_token_expires_at = NULL,
     github_owner = NULL, github_repo = NULL, github_connected_at = NULL, vault_provider = $1,
     vault_ready = CASE WHEN $1 = 'google' THEN vault_ready ELSE false END WHERE id = $2`,
    [fallback, user.id]
  );
  res.json({ ok: true });
});

// Switch which connected vault is active, when a user has both.
githubOAuthRouter.post("/use", requireAuth, async (req, res) => {
  const user = req.user!;
  if (!user.github_token || !user.github_owner || !user.github_repo) { res.status(409).json({ error: "Connect GitHub first" }); return; }
  await pool.query("UPDATE users SET vault_provider = 'github' WHERE id = $1", [user.id]);
  res.json({ ok: true });
});