// ── "Connect Google Drive" flow ──────────────────────────────────────
// An alternative to the GitHub vault, for people who'd rather not deal
// with repos — everything lives in one private folder in their own
// Google Drive, created with the `drive.file` scope (Mastiska can only
// ever see files it created itself). Needs a Google Cloud OAuth client
// — create one at https://console.cloud.google.com/apis/credentials
// (OAuth client ID, type "Web application"), add authorized redirect
// URI <your-site>/api/google/callback, enable the Google Drive API,
// then set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the environment.
// While the OAuth consent screen is in "Testing" mode, only the test
// users you add in the Cloud Console can connect — that's a Google
// limit, not a Mastiska one; "Publish" the app there to lift it.

import { Router } from "express";
import { randomBytes } from "crypto";
import { pool } from "./db";
import { encrypt, decrypt, decryptOrNull } from "./lib/crypto";
import { GoogleVaultAdapter } from "./vault/google";
import { requireAuth } from "./auth";

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const SITE_URL = process.env.SITE_URL || "http://localhost:8000";
const SCOPE = "https://www.googleapis.com/auth/drive.file";

export const googleOAuthRouter = Router();

// Step 1: send the user to Google to authorize.
googleOAuthRouter.get("/connect", requireAuth, async (req, res) => {
  if (!CLIENT_ID) { res.status(500).send("Google Drive isn't configured yet (missing GOOGLE_CLIENT_ID)."); return; }
  const state = randomBytes(24).toString("hex");
  await pool.query("INSERT INTO oauth_state (state, user_id) VALUES ($1, $2)", [state, req.user!.id]);
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: `${SITE_URL}/api/google/callback`,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent", // guarantees a refresh_token even on a reconnect
    state,
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

// Step 2: Google redirects back here with a code + our state.
googleOAuthRouter.get("/callback", async (req, res) => {
  try {
    const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
    if (error) { res.status(400).send(`Google said: ${error}`); return; }
    if (!code || !state) { res.status(400).send("Missing code or state."); return; }

    const stateRow = await pool.query("SELECT user_id FROM oauth_state WHERE state = $1", [state]);
    if (!stateRow.rows[0]) { res.status(400).send("This authorization link expired. Please try connecting again."); return; }
    const userId = stateRow.rows[0].user_id as number;
    await pool.query("DELETE FROM oauth_state WHERE state = $1", [state]);

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        code,
        grant_type: "authorization_code",
        redirect_uri: `${SITE_URL}/api/google/callback`,
      }),
    });
    const tokenData: any = await tokenRes.json();
    if (!tokenData.access_token) {
      console.error("[google-oauth] token exchange failed:", JSON.stringify(tokenData).slice(0, 300));
      res.status(400).send("Google didn't return a token. Please try again.");
      return;
    }

    const expiresAt = tokenData.expires_in ? new Date(Date.now() + Number(tokenData.expires_in) * 1000) : null;

    // Create (or find) the one private app folder, same as the GitHub
    // flow's "create a repo" step, but automatic — nothing to pick.
    const folderRes = await fetch(
      "https://www.googleapis.com/drive/v3/files?q=" +
        encodeURIComponent(`name='Mastiska Vault' and mimeType='application/vnd.google-apps.folder' and trashed=false`) +
        "&fields=files(id)",
      { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
    );
    const folderData: any = await folderRes.json();
    let folderId: string | undefined = folderData.files?.[0]?.id;
    if (!folderId) {
      const createRes = await fetch("https://www.googleapis.com/drive/v3/files", {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenData.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Mastiska Vault", mimeType: "application/vnd.google-apps.folder" }),
      });
      const created: any = await createRes.json();
      folderId = created.id;
    }
    if (!folderId) { res.status(500).send("Connected to Google, but couldn't create your vault folder. Please try again."); return; }

    await pool.query(
      `UPDATE users SET google_token = $1, google_refresh_token = $2, google_token_expires_at = $3,
       google_folder_id = $4, google_connected_at = now(), vault_provider = 'google' WHERE id = $5`,
      [
        encrypt(tokenData.access_token),
        tokenData.refresh_token ? encrypt(tokenData.refresh_token) : null,
        expiresAt,
        folderId,
        userId,
      ]
    );

    try {
      const vault = new GoogleVaultAdapter(tokenData.access_token, folderId, tokenData.refresh_token, userId);
      await vault.bootstrap();
      await pool.query("UPDATE users SET vault_ready = true WHERE id = $1", [userId]);
    } catch (e) {
      console.error("[google-oauth] bootstrap failed:", e);
      res.redirect("/?onboarding=ai-key&warning=setup");
      return;
    }
    res.redirect("/?onboarding=ai-key");
  } catch (e) {
    console.error("[google-oauth] callback error:", e);
    res.status(500).send("Something went wrong connecting Google Drive. Please try again.");
  }
});

// Disconnect — keeps the account, drops the vault link. Falls back to
// GitHub as the active provider if that's still connected.
googleOAuthRouter.post("/disconnect", requireAuth, async (req, res) => {
  const user = req.user!;
  const fallback = user.github_token && user.github_owner && user.github_repo ? "github" : "google";
  await pool.query(
    `UPDATE users SET google_token = NULL, google_refresh_token = NULL, google_token_expires_at = NULL,
     google_folder_id = NULL, google_connected_at = NULL, vault_provider = $1,
     vault_ready = CASE WHEN $1 = 'github' THEN vault_ready ELSE false END WHERE id = $2`,
    [fallback, user.id]
  );
  res.json({ ok: true });
});

// Switch which connected vault is active, when a user has both.
googleOAuthRouter.post("/use", requireAuth, async (req, res) => {
  const user = req.user!;
  if (!user.google_token || !user.google_folder_id) { res.status(409).json({ error: "Connect Google Drive first" }); return; }
  await pool.query("UPDATE users SET vault_provider = 'google' WHERE id = $1", [user.id]);
  res.json({ ok: true });
});