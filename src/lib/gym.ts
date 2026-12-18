// ── Gym (Gym/YYYY-MM-DD.md) ──────────────────────────────────────────
export const MUSCLE_GROUPS: Record<string, string> = {
  chest: "Chest & Triceps",
  back: "Back & Biceps",
  legs: "Legs",
  fullbody: "Full Body",
  shoulders: "Shoulders",
  arms: "Arms",
  core: "Core",
  cardio: "Cardio",
};

export type GymSet = { name: string; sets: number; reps: number; weight: number; unit: "kg" | "lb" };
export type GymSession = { time: string; muscleLabel?: string; exercises: GymSet[]; notes: string[] };

const EX_LINE = /^-\s*(.+?)\s*—\s*(\d+)\s*×\s*(\d+)\s*@\s*(\d+(?:\.\d+)?)\s*(kg|lb)\s*$/;
const HEADER_LINE = /^(\d{2}:\d{2})(?:\s*—\s*(.+))?$/;

// A single structured exercise line, written so it stays readable in Obsidian
// too: "- Bench press — 4×8 @ 80kg". Parseable with EX_LINE above.
export function formatExercise(e: GymSet): string {
  const name = (e.name || "Exercise").trim().slice(0, 60);
  const sets = Math.max(1, Math.round(e.sets) || 1);
  const reps = Math.max(1, Math.round(e.reps) || 1);
  const weight = Math.max(0, e.weight || 0);
  const unit = e.unit === "lb" ? "lb" : "kg";
  return `- ${name} — ${sets}×${reps} @ ${weight}${unit}`;
}

export function parseExerciseLine(line: string): GymSet | null {
  const m = line.trim().match(EX_LINE);
  if (!m) return null;
  return { name: m[1], sets: +m[2], reps: +m[3], weight: +m[4], unit: m[5] as "kg" | "lb" };
}

// Parses one day's Gym/<date>.md body into structured sessions, so the
// frontend never has to re-parse markdown and old (free-text) entries still
// show up — just as a plain note line instead of a structured exercise row.
export function parseGymDay(content: string): GymSession[] {
  const body = content.replace(/^# .+\n?/, "");
  const blocks = body.split(/\n(?=### )/).map(b => b.replace(/^### /, "")).filter(b => b.trim());
  const sessions: GymSession[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const headerLine = (lines.shift() || "").trim();
    const hm = headerLine.match(HEADER_LINE);
    const time = hm?.[1] || headerLine || "—";
    const muscleLabel = hm?.[2]?.trim();
    const exercises: GymSet[] = [];
    const notes: string[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const ex = parseExerciseLine(line);
      if (ex) exercises.push(ex);
      else notes.push(line.replace(/^-\s*/, "").trim());
    }
    sessions.push({ time, muscleLabel, exercises, notes });
  }
  return sessions;
}