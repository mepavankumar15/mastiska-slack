// ── Account database ────────────────────────────────────────────────
// This Postgres database holds ONLY accounts and connection settings —
// email, password hash, encrypted GitHub token, encrypted AI key.
// It never holds anyone's tasks, notes, workouts or expenses — that
// data lives in each user's own GitHub repo, read and written live.
//
// Point DATABASE_URL at any free Postgres (Neon, Supabase, Render
// Postgres all work). Run `npm run migrate` once to create the tables.

import { Pool } from "pg";
import "dotenv/config";

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost") ? false : { rejectUnauthorized: false },
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id              SERIAL PRIMARY KEY,
  email           TEXT UNIQUE NOT NULL,
  name            TEXT,
  password_hash   TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- GitHub vault connection (encrypted at rest — see src/lib/crypto.ts)
  github_token    TEXT,            -- encrypted
  github_refresh_token TEXT,       -- encrypted; used to silently renew an expired github_token
  github_token_expires_at TIMESTAMPTZ, -- when github_token stops working (NULL = doesn't expire)
  github_owner    TEXT,            -- repo owner/org, plain (not secret)
  github_repo     TEXT,            -- repo name, plain (not secret)
  github_connected_at TIMESTAMPTZ,

  -- Bring-your-own AI key (encrypted at rest)
  groq_api_key    TEXT,            -- encrypted
  groq_model      TEXT DEFAULT 'openai/gpt-oss-120b',

  vault_ready     BOOLEAN NOT NULL DEFAULT false, -- true once first-run bootstrap has created the folder structure
  onboarded       BOOLEAN NOT NULL DEFAULT false   -- true once the new-user welcome dashboard has been dismissed
);

CREATE TABLE IF NOT EXISTS oauth_state (
  state       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per browser/device that has granted notification permission.
-- A user can have several (phone + laptop) — we push to all of them.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    TEXT UNIQUE NOT NULL,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Dedupe table: a reminder's raw markdown line, hashed, so the
-- once-a-minute scheduler never pushes the same reminder twice.
CREATE TABLE IF NOT EXISTS notified_reminders (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reminder_key TEXT NOT NULL,
  notified_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, reminder_key)
);
`;

// Columns added after the initial release — CREATE TABLE IF NOT EXISTS
// above won't add these to a table that already exists, so patch it here.
const MIGRATIONS = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS github_refresh_token TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS github_token_expires_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarded BOOLEAN NOT NULL DEFAULT false;
`;

export async function migrate(): Promise<void> {
  await pool.query(SCHEMA);
  await pool.query(MIGRATIONS);
  console.log("✅ Database schema is up to date.");
}

export type UserRow = {
  id: number;
  email: string;
  name: string | null;
  password_hash: string;
  created_at: Date;
  github_token: string | null;
  github_refresh_token: string | null;
  github_token_expires_at: Date | null;
  github_owner: string | null;
  github_repo: string | null;
  github_connected_at: Date | null;
  groq_api_key: string | null;
  groq_model: string;
  vault_ready: boolean;
  onboarded: boolean;
};

// Allows `npm run migrate` to be run standalone: tsx src/db.ts
if (require.main === module) {
  migrate().then(() => pool.end()).catch(e => { console.error(e); process.exit(1); });
}