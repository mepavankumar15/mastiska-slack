// ── Reminders (Reminders/reminders.md) ───────────────────────────────
// Unlike the original single-user bot, there's no in-memory cache here —
// each request reads the file fresh. Lists are small, and this keeps
// every user's reminders fully isolated with zero shared state.
import type { VaultAdapter } from "../vault/adapter";

export type Reminder = { whenMs: number; text: string; line: string };
export const REMINDER_FILE = "Reminders/reminders.md";
const REMINDER_LINE = /^- \[ \] (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) \| (.+)$/;

// "Sat, 21 Nov · 6:30 PM" instead of a raw "2026-11-21 18:30" — the raw
// ISO form was what made the Home "Up next" row and the reminders list
// look flat; this matches the friendly date format the header already
// uses (fmtDate in index.html).
export const fmtIST = (ms: number) => {
  const d = new Date(ms + 5.5 * 3600000);
  const date = d.toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  const time = d.toLocaleTimeString("en-IN", { timeZone: "UTC", hour: "numeric", minute: "2-digit", hour12: true }).toUpperCase();
  return `${date} · ${time}`;
};

// Raw "YYYY-MM-DD HH:MM" in IST — this is the on-disk line format
// REMINDER_LINE parses back out, kept separate from fmtIST's friendly
// display string above (a reminder written with the friendly format
// would never match REMINDER_LINE again, so loadReminders() would
// silently drop it — new reminders would be saved but never show up).
export const rawIST = (ms: number): { date: string; time: string } => {
  const d = new Date(ms + 5.5 * 3600000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
  };
};

const istParts = (ms: number) => {
  const d = new Date(ms + 5.5 * 3600000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate() };
};
const istToMs = (y: number, mo: number, d: number, h: number, mi: number) => Date.UTC(y, mo, d, h, mi) - 5.5 * 3600000;

// "5pm …", "17:30 …", "tomorrow 9am …", "2026-12-01 18:00 …", "in 30m …"
export function parseWhen(input: string): { whenMs: number; rest: string } | null {
  let s = input.trim();
  const now = Date.now();
  let m = s.match(/^in\s+(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)\b\s*/i);
  if (m) {
    const hours = /^h/i.test(m[2]);
    return { whenMs: now + Number(m[1]) * (hours ? 3600000 : 60000), rest: s.slice(m[0].length) };
  }
  let dateParts: [number, number, number] | null = null;
  let dayOffset: number | null = null;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+/))) { dateParts = [+m[1], +m[2] - 1, +m[3]]; s = s.slice(m[0].length); }
  else if ((m = s.match(/^tomorrow\s+/i))) { dayOffset = 1; s = s.slice(m[0].length); }
  else if ((m = s.match(/^today\s+/i))) { dayOffset = 0; s = s.slice(m[0].length); }
  const t = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?!\w)\s*/i);
  if (!t || (!t[2] && !t[3])) return null;
  let h = +t[1];
  const mi = t[2] ? +t[2] : 0;
  if (t[3]) { if (h < 1 || h > 12) return null; h = (h % 12) + (t[3].toLowerCase() === "pm" ? 12 : 0); }
  if (h > 23 || mi > 59) return null;
  const p = istParts(now);
  let when = dateParts
    ? istToMs(dateParts[0], dateParts[1], dateParts[2], h, mi)
    : istToMs(p.y, p.mo, p.d + (dayOffset ?? 0), h, mi);
  if (!dateParts && dayOffset === null && when <= now) when += 86400000;
  return { whenMs: when, rest: s.slice(t[0].length) };
}

export async function loadReminders(vault: VaultAdapter): Promise<Reminder[]> {
  const f = vault.readCached ? await vault.readCached(REMINDER_FILE) : await vault.read(REMINDER_FILE);
  if (!f) return [];
  const out: Reminder[] = [];
  for (const line of f.content.split("\n")) {
    const m = line.match(REMINDER_LINE);
    if (m) out.push({ whenMs: Date.parse(`${m[1]}T${m[2]}:00+05:30`), text: m[3], line });
  }
  return out.sort((a, b) => a.whenMs - b.whenMs);
}

export async function markReminder(vault: VaultAdapter, line: string, mark: string): Promise<void> {
  const f = await vault.read(REMINDER_FILE);
  if (!f) return;
  const body = f.content.split("\n").map(l => (l === line ? l.replace("- [ ]", `- [${mark}]`) : l)).join("\n");
  await vault.write(REMINDER_FILE, body.trimEnd(), false);
}