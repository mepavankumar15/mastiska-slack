// ── Web Push ──────────────────────────────────────────────────────
// Real browser/phone push notifications for reminders, delivered even
// when Mastiska isn't open. Uses the standard Web Push protocol (VAPID)
// — no third-party notification service, no app store, works on any
// browser that supports PWAs (iOS needs the app "installed" to the
// home screen first; that's an Apple restriction, not something we can
// work around).
import webpush from "web-push";
import { pool } from "../db";

const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const CONTACT_EMAIL = process.env.VAPID_CONTACT_EMAIL || "mailto:admin@example.com";

export const pushEnabled = !!(PUBLIC_KEY && PRIVATE_KEY);
export const vapidPublicKey = PUBLIC_KEY;

if (pushEnabled) {
  webpush.setVapidDetails(CONTACT_EMAIL, PUBLIC_KEY, PRIVATE_KEY);
} else {
  console.warn("⚠️  VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set — push notifications are disabled.");
}

export type PushPayload = { title: string; body: string; tag?: string; url?: string };

// Sends to every device a user has subscribed from. A dead subscription
// (user uninstalled, cleared site data, etc.) comes back as 404/410 —
// we quietly delete those instead of retrying them forever.
export async function sendPushToUser(userId: number, payload: PushPayload): Promise<void> {
  if (!pushEnabled) return;
  const { rows } = await pool.query(
    "SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1",
    [userId]
  );
  await Promise.all(
    rows.map(async (row) => {
      try {
        await webpush.sendNotification(
          { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
          JSON.stringify(payload)
        );
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) {
          await pool.query("DELETE FROM push_subscriptions WHERE id = $1", [row.id]);
        } else {
          console.error(`[push] failed for user ${userId}:`, e?.message || e);
        }
      }
    })
  );
}