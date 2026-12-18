// ── IST date/time helpers ────────────────────────────────────────────
// NOTE: hardcoded to IST (UTC+5.5) for now, matching the original
// single-user bot. For a global product this should become a
// per-user timezone setting — flagged for a later phase.
export function istDate(offsetDays = 0): string {
  return new Date(Date.now() + 5.5 * 3600000 + offsetDays * 86400000).toISOString().split("T")[0];
}
export function istTime(): string {
  return new Date(Date.now() + 5.5 * 3600000).toISOString().split("T")[1].substring(0, 5);
}