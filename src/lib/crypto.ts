// ── Secret encryption at rest ───────────────────────────────────────
// Every user's GitHub token and AI API key is stored encrypted, never
// in plain text. MASTER_KEY must be a 32-byte key, given as a 64-char
// hex string in the environment. Generate one with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

const MASTER_KEY_HEX = process.env.MASTER_KEY || "";
if (!MASTER_KEY_HEX || MASTER_KEY_HEX.length !== 64) {
  console.warn(
    "⚠️  MASTER_KEY is missing or not a 64-char hex string. " +
    "Secrets cannot be encrypted safely until this is set. " +
    "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
  );
}
const KEY = Buffer.from(MASTER_KEY_HEX.padEnd(64, "0").slice(0, 64), "hex");

// Format: iv(12) + authTag(16) + ciphertext, all base64
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

export function decrypt(encoded: string): string {
  const buf = Buffer.from(encoded, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

// Convenience: encrypt/decrypt that pass through null/undefined untouched
export function encryptOrNull(plain: string | null | undefined): string | null {
  return plain ? encrypt(plain) : null;
}
export function decryptOrNull(encoded: string | null | undefined): string | null {
  return encoded ? decrypt(encoded) : null;
}