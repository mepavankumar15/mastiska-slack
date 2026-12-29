// ── Mastiska — multi-tenant server (Phase 1) ─────────────────────────
// Every user signs in, connects their own GitHub vault, and brings
// their own AI key. This file wires up: accounts, GitHub OAuth, and
// two ported features (Tasks, Notes) proving the whole pattern works
// end-to-end before the rest of the features are ported the same way.
import express from "express";
import compression from "compression";
import cookieParser from "cookie-parser";
import path from "path";
import "dotenv/config";

import { migrate, pool } from "./db";
import { authRouter, requireAuth, requireVault } from "./auth";
import { githubOAuthRouter } from "./github-oauth";
import { googleOAuthRouter } from "./google-oauth";
import { istDate, istTime } from "./lib/dates";
import { loadTasks, markDone, addTasks, deleteTask, moveTask } from "./lib/tasks";
import { askAI, DEFAULT_AI_MODEL } from "./lib/ai";
import { MUSCLE_GROUPS, formatExercise, parseGymDay } from "./lib/gym";
import { parseExpenses } from "./lib/expenses";
import { loadHabits } from "./lib/habits";
import { loadReminders, markReminder, parseWhen, fmtIST, rawIST, REMINDER_FILE } from "./lib/reminders";
import { fetchPage } from "./lib/links";
import { buildWeeklyReview } from "./lib/review";
import { findInVault } from "./lib/search";
import { askVault } from "./lib/ask";
import { suggestCategory } from "./lib/categorize";
import { pushEnabled, vapidPublicKey, sendPushToUser } from "./lib/push";
import { decrypt, decryptOrNull } from "./lib/crypto";
import { GithubVaultAdapter } from "./vault/github";
import { GoogleVaultAdapter } from "./vault/google";
import { billingRouter } from "./billing";
import crypto from "crypto";

const qp = (v: any, d = ""): string => (typeof v === "string" ? v : d);

const app = express();
app.use(compression());
// `verify` stashes the exact raw bytes on the request before JSON-parsing
// them — the Dodo webhook route needs those exact bytes to check the
// signature (a re-serialized req.body won't byte-match what Dodo signed),
// while every other route just uses the parsed req.body as normal.
app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "../public")));

app.use("/api/auth", authRouter);
app.use("/api/github", githubOAuthRouter);
app.use("/api/google", googleOAuthRouter);
app.use("/api/billing", billingRouter);

// ── Tasks ─────────────────────────────────────────────────────────
app.get("/api/tasks", requireAuth, requireVault, async (req, res) => {
  try {
    const date = qp(req.query.date, istDate(0));
    const tasks = await loadTasks(req.vault!, date);
    res.json({ date, tasks });
  } catch {
    res.json({ tasks: [] });
  }
});

app.post("/api/tasks", requireAuth, requireVault, async (req, res) => {
  try {
    const { items, forToday, date: explicitDate } = req.body ?? {};
    if (!Array.isArray(items) || !items.length) { res.json({ error: "No items" }); return; }
    // explicitDate lets the weekly grid add a task to any visible day (or
    // "someday"); forToday/tomorrow is the older two-option shorthand the
    // existing Tasks screen still uses.
    const date = explicitDate || istDate(forToday ? 0 : 1);
    const ok = await addTasks(req.vault!, date, items);
    res.json({ ok, date, added: items.length });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

app.post("/api/tasks/done", requireAuth, requireVault, async (req, res) => {
  try {
    const { which, undo, date } = req.body ?? {};
    const nums: number[] = Array.isArray(which) ? which : [which];
    const result = await markDone(req.vault!, date || istDate(0), nums, undo ?? false);
    if (!result) { res.json({ error: "No tasks" }); return; }
    res.json({ ok: result.ok, done: result.done, total: result.total });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

app.post("/api/tasks/delete", requireAuth, requireVault, async (req, res) => {
  try {
    const { date, index } = req.body ?? {};
    if (!date || !index) { res.json({ error: "date and index required" }); return; }
    const result = await deleteTask(req.vault!, date, Number(index));
    if (!result) { res.json({ error: "Not found" }); return; }
    res.json({ ok: result.ok });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

app.post("/api/tasks/move", requireAuth, requireVault, async (req, res) => {
  try {
    const { fromDate, index, toDate } = req.body ?? {};
    if (!fromDate || !index || !toDate) { res.json({ error: "fromDate, index and toDate required" }); return; }
    const ok = await moveTask(req.vault!, fromDate, Number(index), toDate);
    res.json({ ok });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// One round trip for the whole weekly grid: 7 day columns + the
// "someday" backlog, instead of 8 separate /api/tasks calls.
app.get("/api/tasks/week", requireAuth, requireVault, async (req, res) => {
  try {
    const start = qp(req.query.start, istDate(0));
    const dates = [...Array(7)].map((_, i) => {
      const d = new Date(start + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });
    const [someday, ...days] = await Promise.all([
      loadTasks(req.vault!, "someday"),
      ...dates.map(d => loadTasks(req.vault!, d)),
    ]);
    res.json({ dates, days, someday });
  } catch (e: any) {
    res.json({ error: e.message, dates: [], days: [], someday: [] });
  }
});

// The monthly calendar: every day in the given month with its task
// titles — free-tier version is task-only (no gym/money/habit overlay).
app.get("/api/tasks/month", requireAuth, requireVault, async (req, res) => {
  try {
    const ym = qp(req.query.month, istDate(0).slice(0, 7));
    const [y, m] = ym.split("-").map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const dates = [...Array(daysInMonth)].map((_, i) => `${ym}-${String(i + 1).padStart(2, "0")}`);
    const results = await Promise.all(dates.map(d => loadTasks(req.vault!, d)));
    const days = dates.map((d, i) => ({ date: d, tasks: results[i] }));
    res.json({ month: ym, days });
  } catch (e: any) {
    res.json({ error: e.message, month: "", days: [] });
  }
});

app.post("/api/tasks/carry", requireAuth, requireVault, async (req, res) => {
  try {
    const today = istDate(0);
    const tmrw = istDate(1);
    const tasks = await loadTasks(req.vault!, today);
    if (!tasks.length) { res.json({ error: "No tasks today" }); return; }
    const have = new Set((await loadTasks(req.vault!, tmrw)).map(t => t.text.toLowerCase()));
    const items = tasks.filter(t => !t.done && !have.has(t.text.toLowerCase())).map(t => t.text);
    if (!items.length) { res.json({ ok: true, moved: 0 }); return; }
    const ok = await req.vault!.appendEntry(`Todos/${tmrw}.md`, `# Tasks — ${tmrw}\n\n`, items.map(t => `- [ ] ${t}`).join("\n"));
    res.json({ ok, moved: items.length });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Notes ─────────────────────────────────────────────────────────
app.get("/api/notes", requireAuth, requireVault, async (req, res) => {
  try {
    const files = await req.vault!.loadAll(30_000);
    const days = [...Array(7)].map((_, i) => istDate(i - 6));
    const notes: { date: string; content: string }[] = [];
    for (const d of days.reverse()) {
      const content = files.get(`Notes/${d}.md`);
      if (content) notes.push({ date: d, content: content.replace(/^# .+\n/, "").trim() });
    }
    res.json({ notes });
  } catch {
    res.json({ notes: [] });
  }
});

app.post("/api/notes", requireAuth, requireVault, async (req, res) => {
  try {
    const { text } = req.body ?? {};
    if (!text) { res.json({ error: "No text" }); return; }
    const date = istDate(0);
    const ok = await req.vault!.appendEntry(`Notes/${date}.md`, `# Daily Notes — ${date}\n`, `\n### ${istTime()}\n${text}`);
    res.json({ ok });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── A tiny AI-backed route to prove the BYO-key wiring works too ──
app.post("/api/notes/summarize", requireAuth, requireVault, async (req, res) => {
  try {
    if (!req.groqKey) { res.status(409).json({ error: "Add your AI key in Settings first" }); return; }
    const files = await req.vault!.loadAll(30_000);
    const days = [...Array(7)].map((_, i) => istDate(i - 6));
    const text = days.map(d => files.get(`Notes/${d}.md`)).filter(Boolean).join("\n\n");
    if (!text.trim()) { res.json({ summary: "No notes from the last 7 days to summarize." }); return; }
    const summary = await askAI(
      req.groqKey,
      req.groqModel || DEFAULT_AI_MODEL,
      "Summarize this week's notes in 3-5 short bullet points. Plain text, no markdown.",
      text,
      req.aiBaseUrl
    );
    res.json({ summary });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Home (dashboard overview) ──────────────────────────────────────
app.get("/api/home", requireAuth, requireVault, async (req, res) => {
  try {
    const today = istDate(0);
    const ym = today.slice(0, 7);
    // One shared, cached snapshot read instead of 3 separate GitHub API
    // round trips — loadTasks/loadReminders below both prefer this same
    // cache (via readCached), so this also warms it for them.
    await req.vault!.loadAll(30_000);
    const [tasks, ef, reminders] = await Promise.all([
      loadTasks(req.vault!, today),
      req.vault!.readCached ? req.vault!.readCached(`Expenses/${ym}.md`) : req.vault!.read(`Expenses/${ym}.md`),
      loadReminders(req.vault!),
    ]);
    const done = tasks.filter(t => t.done).length;

    const todayExps = ef ? parseExpenses(ef.content).filter(e => e.date === today) : [];
    const todayTotal = todayExps.reduce((s, e) => s + e.amount, 0);

    const nextRem = reminders[0] ?? null;

    res.json({
      date: today,
      tasks: { done, total: tasks.length, items: tasks.slice(0, 5) },
      spending: { today: Math.round(todayTotal) },
      nextReminder: nextRem ? { when: fmtIST(nextRem.whenMs), text: nextRem.text } : null,
    });
  } catch {
    res.json({ date: istDate(0), tasks: { done: 0, total: 0, items: [] }, spending: { today: 0 }, nextReminder: null });
  }
});

// ── Gym ─────────────────────────────────────────────────────────────
// GET returns pre-parsed, structured sessions (not raw markdown) so the
// frontend never re-parses text, and week view fires all reads in
// parallel (one round-trip's worth of latency) instead of 7 sequential
// GitHub API calls.
app.get("/api/gym", requireAuth, requireVault, async (req, res) => {
  try {
    const view = qp(req.query.view, "today");
    const today = istDate(0);
    const days = view === "week" ? [0, -1, -2, -3, -4, -5, -6].map(o => istDate(o)) : [view === "yesterday" ? istDate(-1) : today];
    // One cached snapshot fetch, then look up every day's file from the
    // same in-memory map — not N separate (even if parallel) GitHub API
    // calls, and repeat navigation within the cache window is instant.
    const files = await req.vault!.loadAll(30_000);
    const parts = days
      .map(date => ({ date, content: files.get(`Gym/${date}.md`) || "" }))
      .filter(x => x.content.trim())
      .map(x => ({ date: x.date, sessions: parseGymDay(x.content) }));
    res.json({ parts });
  } catch {
    res.json({ parts: [] });
  }
});

app.post("/api/gym", requireAuth, requireVault, async (req, res) => {
  try {
    const { muscle, exercises, content, type } = req.body ?? {};
    const date = istDate(0);
    const muscleLabel = muscle ? (MUSCLE_GROUPS[muscle] || muscle) : null;
    let entry: string;
    if (type === "pr") {
      if (!content) { res.json({ error: "No content" }); return; }
      entry = `\n### ${istTime()}\nPR: ${content}`;
    } else if (type === "weight") {
      if (!content) { res.json({ error: "No content" }); return; }
      entry = `\n### ${istTime()}\nWeight: ${content}`;
    } else {
      if (!Array.isArray(exercises) || !exercises.length) { res.json({ error: "No exercises" }); return; }
      const lines = exercises.map((e: any) => formatExercise(e)).join("\n");
      entry = `\n### ${istTime()}${muscleLabel ? ` — ${muscleLabel}` : ""}\n${lines}`;
    }
    const ok = await req.vault!.appendEntry(`Gym/${date}.md`, `# Workout — ${date}\n`, entry);
    res.json({ ok, muscleLabel });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Expenses ────────────────────────────────────────────────────────
app.get("/api/expenses", requireAuth, requireVault, async (req, res) => {
  try {
    const period = qp(req.query.period, "month");
    const today = istDate(0);
    const ym = today.slice(0, 7);
    const f = req.vault!.readCached ? await req.vault!.readCached(`Expenses/${ym}.md`) : await req.vault!.read(`Expenses/${ym}.md`);
    const all = f ? parseExpenses(f.content) : [];
    const cutoff = period === "week" ? istDate(-6) : ym + "-01";
    const filtered = all.filter(e => e.date >= cutoff);
    const total = filtered.reduce((s, e) => s + e.amount, 0);
    const byCategory: Record<string, number> = {};
    for (const e of filtered) byCategory[e.cat] = (byCategory[e.cat] || 0) + e.amount;
    res.json({ total: Math.round(total), byCategory, entries: filtered.slice(-20).reverse() });
  } catch {
    res.json({ total: 0, byCategory: {}, entries: [] });
  }
});

app.post("/api/expenses", requireAuth, requireVault, async (req, res) => {
  try {
    const { amount, category, note } = req.body ?? {};
    if (!amount || isNaN(Number(amount))) { res.json({ error: "Invalid amount" }); return; }
    const ym = istDate(0).slice(0, 7);
    const ok = await req.vault!.appendEntry(
      `Expenses/${ym}.md`,
      `# Expenses — ${ym}\n\n`,
      `- ${istDate(0)} | ${Number(amount)} | ${(category || "misc").replace(/\|/g, "")} | ${(note || "").replace(/\|/g, "")}`
    );
    res.json({ ok });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

app.delete("/api/expenses/last", requireAuth, requireVault, async (req, res) => {
  try {
    const ym = istDate(0).slice(0, 7);
    const f = await req.vault!.read(`Expenses/${ym}.md`);
    if (!f) { res.json({ ok: false, message: "Nothing to undo" }); return; }
    const lines = f.content.split("\n");
    let idx = -1;
    lines.forEach((l, i) => { if (/^- \d{4}-\d{2}-\d{2} \|/.test(l)) idx = i; });
    if (idx < 0) { res.json({ ok: false, message: "Nothing to undo" }); return; }
    lines.splice(idx, 1);
    const ok = await req.vault!.write(`Expenses/${ym}.md`, lines.join("\n").trimEnd(), false);
    res.json({ ok });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Habits ──────────────────────────────────────────────────────────
app.get("/api/habits", requireAuth, requireVault, async (req, res) => {
  try {
    const days = [...Array(7)].map((_, i) => istDate(i - 6));
    const ym = istDate(0).slice(0, 7);
    const logs = await loadHabits(req.vault!, [ym]);
    const habitMap: Record<string, Record<string, string>> = {};
    for (const log of logs) {
      if (!habitMap[log.name]) habitMap[log.name] = {};
      habitMap[log.name][log.date] = log.value;
    }
    const grid = Object.entries(habitMap).map(([name, dayMap]) => ({
      name,
      days: days.map(d => ({ date: d, logged: !!dayMap[d], value: dayMap[d] || "" })),
    }));
    res.json({ days, grid });
  } catch {
    res.json({ days: [], grid: [] });
  }
});

// A GitHub-style contribution graph: total habit logs (any habit) per
// day for the trailing ~53 weeks, aligned so the grid always starts on
// a Sunday — the frontend just lays this flat array into 7-row columns.
app.get("/api/habits/heatmap", requireAuth, requireVault, async (req, res) => {
  try {
    const RANGE_DAYS = 371;
    const todayStr = istDate(0);
    const endDate = new Date(todayStr + "T00:00:00Z");
    const start = new Date(endDate);
    start.setUTCDate(start.getUTCDate() - (RANGE_DAYS - 1));
    start.setUTCDate(start.getUTCDate() - start.getUTCDay()); // back up to the Sunday on/before start

    const months = new Set<string>();
    for (const d = new Date(start); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
      months.add(d.toISOString().slice(0, 7));
    }
    const logs = await loadHabits(req.vault!, [...months]);
    const counts: Record<string, number> = {};
    for (const log of logs) counts[log.date] = (counts[log.date] || 0) + 1;

    const days: { date: string; count: number }[] = [];
    for (const d = new Date(start); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
      const ds = d.toISOString().slice(0, 10);
      days.push({ date: ds, count: counts[ds] || 0 });
    }
    res.json({ days, today: todayStr });
  } catch (e: any) {
    res.json({ days: [], error: e.message });
  }
});

app.post("/api/habits", requireAuth, requireVault, async (req, res) => {
  try {
    const { name, value } = req.body ?? {};
    if (!name) { res.json({ error: "Name required" }); return; }
    const ym = istDate(0).slice(0, 7);
    const ok = await req.vault!.appendEntry(
      `Habits/${ym}.md`,
      `# Habits — ${ym}\n\n`,
      `- ${istDate(0)} | ${String(name).toLowerCase().replace(/\|/g, "")} | ${value || "✓"}`
    );
    res.json({ ok });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Reminders ───────────────────────────────────────────────────────
app.get("/api/reminders", requireAuth, requireVault, async (req, res) => {
  try {
    const sorted = await loadReminders(req.vault!);
    res.json({ reminders: sorted.map((r, i) => ({ n: i + 1, when: fmtIST(r.whenMs), text: r.text })) });
  } catch {
    res.json({ reminders: [] });
  }
});

app.post("/api/reminders", requireAuth, requireVault, async (req, res) => {
  try {
    const { when, text } = req.body ?? {};
    if (!when || !text) { res.json({ error: "Need 'when' and 'text'" }); return; }
    const parsed = parseWhen(when + " " + text);
    if (!parsed || parsed.whenMs <= Date.now()) { res.json({ error: "Couldn't parse that time" }); return; }
    const whenMs = Math.ceil(parsed.whenMs / 60000) * 60000;
    const { date, time } = rawIST(whenMs);
    const line = `- [ ] ${date} ${time} | ${text}`;
    const ok = await req.vault!.appendEntry(REMINDER_FILE, "# Reminders\n\n", line);
    res.json({ ok, when: fmtIST(whenMs) });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

app.delete("/api/reminders/:n", requireAuth, requireVault, async (req, res) => {
  try {
    const n = parseInt(qp(req.params.n, "0"));
    const sorted = await loadReminders(req.vault!);
    const r = sorted[n - 1];
    if (!r) { res.json({ error: "Not found" }); return; }
    await markReminder(req.vault!, r.line, "x");
    res.json({ ok: true });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Ideas ───────────────────────────────────────────────────────────
app.post("/api/ideas", requireAuth, requireVault, async (req, res) => {
  try {
    const { text, type } = req.body ?? {};
    if (!text) { res.json({ error: "No text" }); return; }
    const file = type === "project" ? "Ideas/project-ideas.md" : "Ideas/content-ideas.md";
    const header = type === "project" ? "# Project Ideas\n\n" : "# Content Ideas\n\n";
    const ok = await req.vault!.appendEntry(file, header, `- [ ] ${text}  _(${istDate(0)} ${istTime()})_`);
    res.json({ ok });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Links ───────────────────────────────────────────────────────────
app.get("/api/links", requireAuth, requireVault, async (req, res) => {
  try {
    const f = req.vault!.readCached ? await req.vault!.readCached("Links/reading-list.md") : await req.vault!.read("Links/reading-list.md");
    res.json({ content: f?.content || "" });
  } catch {
    res.json({ content: "" });
  }
});

app.post("/api/links", requireAuth, requireVault, async (req, res) => {
  try {
    const { url } = req.body ?? {};
    if (!url) { res.json({ error: "No URL" }); return; }
    const page = await fetchPage(url);
    let summary = "";
    if (page && page.text.length > 200 && req.groqKey) {
      try {
        summary = (
          await askAI(
            req.groqKey,
            req.groqModel || DEFAULT_AI_MODEL,
            "Summarize this web page in 2 short sentences. Plain text, no markdown, no preamble.",
            `Title: ${page.title}\n\n${page.text}`,
            req.aiBaseUrl
          )
        ).replace(/\s+/g, " ").trim();
      } catch {}
    }
    const title = (page?.title || new URL(url).hostname).replace(/[\[\]]/g, "");
    const line = `- [ ] [${title}](${url})${summary ? ` — ${summary}` : ""}  _(${istDate(0)})_`;
    const ok = await req.vault!.appendEntry("Links/reading-list.md", "# Reading List\n\n", line);
    res.json({ ok, title });
  } catch (e: any) {
    res.json({ message: e.message });
  }
});

// ── Weekly review ───────────────────────────────────────────────────
app.post("/api/review", requireAuth, requireVault, async (req, res) => {
  try {
    if (req.user!.plan !== "plus") { res.status(402).json({ error: "The AI weekly review is a Mastiska Plus feature", upsell: true }); return; }
    const { text } = await buildWeeklyReview(req.vault!, req.groqKey, req.groqModel || DEFAULT_AI_MODEL, req.aiBaseUrl);
    res.json({ ok: true, text });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Search ──────────────────────────────────────────────────────────
// Free accounts can search, just not back past 30 days — Plus removes
// that cutoff. Filtering here (after the full search) rather than
// passing a cutoff into findInVault keeps the search module itself
// plan-agnostic; this is the one place that enforces the limit.
const FREE_SEARCH_DAYS = 30;
app.get("/api/search", requireAuth, requireVault, async (req, res) => {
  try {
    const q = qp(req.query.q).trim();
    if (!q) { res.json({ query: "", total: 0, hits: [], truncated: false }); return; }
    const result = await findInVault(req.vault!, q);
    if (req.user!.plan !== "plus") {
      const cutoff = Date.now() - FREE_SEARCH_DAYS * 24 * 3600 * 1000;
      const kept = result.hits.filter(h => !h.date || new Date(h.date).getTime() >= cutoff);
      const hiddenOlder = result.hits.length > kept.length;
      res.json({ ...result, hits: kept, total: kept.length, limitedToDays: hiddenOlder ? FREE_SEARCH_DAYS : null });
      return;
    }
    res.json(result);
  } catch (e: any) {
    res.json({ query: "", total: 0, hits: [], truncated: false, error: e.message });
  }
});

// ── Ask your vault (real Q&A, not exact-word search) ─────────────────
app.post("/api/ask", requireAuth, requireVault, async (req, res) => {
  try {
    if (!req.groqKey) { res.status(409).json({ error: "Add your AI key in Settings first" }); return; }
    const question = String(req.body?.question ?? "").trim();
    if (!question) { res.json({ error: "Ask a question first" }); return; }
    const answer = await askVault(req.vault!, req.groqKey, req.groqModel || DEFAULT_AI_MODEL, question, req.aiBaseUrl);
    res.json({ ok: true, answer });
  } catch (e: any) {
    res.json({ error: e.message });
  }
});

// ── Auto-categorize an expense note (no vault access needed) ─────────
app.post("/api/expenses/suggest-category", requireAuth, async (req, res) => {
  try {
    if (!req.groqKey) { res.json({ category: null }); return; }
    const note = String(req.body?.note ?? "");
    const category = await suggestCategory(req.groqKey, req.groqModel || DEFAULT_AI_MODEL, note, req.aiBaseUrl);
    res.json({ category });
  } catch (e: any) {
    res.json({ category: null, error: e.message });
  }
});

// ── Push notifications ───────────────────────────────────────────
app.get("/api/push/vapid-public-key", requireAuth, (_req, res) => {
  res.json({ key: vapidPublicKey, enabled: pushEnabled });
});

app.post("/api/push/subscribe", requireAuth, async (req, res) => {
  try {
    if (req.user!.plan !== "plus") { res.status(402).json({ error: "Push notifications are a Mastiska Plus feature", upsell: true }); return; }
    const sub = req.body?.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      res.status(400).json({ error: "Invalid subscription" });
      return;
    }
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, p256dh = $3, auth = $4`,
      [req.user!.id, sub.endpoint, sub.keys.p256dh, sub.keys.auth]
    );
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/push/unsubscribe", requireAuth, async (req, res) => {
  try {
    const endpoint = req.body?.endpoint;
    if (endpoint) await pool.query("DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2", [req.user!.id, endpoint]);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/health", (_req, res) => res.send("Mastiska is running"));

const PORT = Number(process.env.PORT) || 8000;

// ── Reminder → push scheduler ────────────────────────────────────
// Runs every minute. Only looks at users who both (a) have a connected
// vault and (b) have granted notification permission on at least one
// device — everyone else costs nothing here. A reminder is pushed once
// (tracked in notified_reminders) and only if it's due within the last
// 24h, so re-enabling push after days away doesn't dump a backlog of
// stale pushes on someone.
async function checkDueReminders(): Promise<void> {
  if (!pushEnabled) return;
  const now = Date.now();
  try {
    const { rows: users } = await pool.query(`
      SELECT u.* FROM users u
      WHERE u.vault_ready = true
        AND (
          (u.vault_provider = 'google' AND u.google_token IS NOT NULL AND u.google_folder_id IS NOT NULL)
          OR (u.vault_provider = 'github' AND u.github_token IS NOT NULL AND u.github_owner IS NOT NULL AND u.github_repo IS NOT NULL)
        )
        AND EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id)
    `);
    for (const u of users) {
      try {
        const vault = u.vault_provider === "google"
          ? new GoogleVaultAdapter(decrypt(u.google_token), u.google_folder_id, decryptOrNull(u.google_refresh_token), u.id)
          : new GithubVaultAdapter(decrypt(u.github_token), u.github_owner, u.github_repo, decryptOrNull(u.github_refresh_token), u.id);
        const reminders = await loadReminders(vault);
        const due = reminders.filter(r => r.whenMs <= now && now - r.whenMs < 24 * 3600000);
        for (const r of due) {
          const key = crypto.createHash("sha256").update(r.line).digest("hex");
          const already = await pool.query(
            "SELECT 1 FROM notified_reminders WHERE user_id = $1 AND reminder_key = $2",
            [u.id, key]
          );
          if (already.rowCount) continue;
          await sendPushToUser(u.id, { title: "Reminder", body: r.text, tag: key, url: "/" });
          await pool.query(
            "INSERT INTO notified_reminders (user_id, reminder_key) VALUES ($1,$2) ON CONFLICT DO NOTHING",
            [u.id, key]
          );
        }
      } catch (e: any) {
        console.error(`[push-scheduler] user ${u.id} failed:`, e?.message || e);
      }
    }
  } catch (e: any) {
    console.error("[push-scheduler] query failed:", e?.message || e);
  }
}

// ── End-of-day "tasks still left" scheduler ──────────────────────
// Runs every minute too, but only does anything from 22:00 IST
// onward: once it's past 22:00 and a user still has unchecked tasks
// for today, send one push and remember it in notified_eod_tasks so
// it doesn't repeat for the rest of the evening. If someone connects
// push, or the server restarts, after 22:00, they still get caught
// by this (it isn't a one-shot "exactly at 22:00:00" check).
async function checkEndOfDayTasks(): Promise<void> {
  if (!pushEnabled) return;
  const hhmm = istTime(); // "HH:MM"
  if (hhmm < "22:00") return;
  const today = istDate();
  try {
    const { rows: users } = await pool.query(`
      SELECT u.* FROM users u
      WHERE u.vault_ready = true
        AND (
          (u.vault_provider = 'google' AND u.google_token IS NOT NULL AND u.google_folder_id IS NOT NULL)
          OR (u.vault_provider = 'github' AND u.github_token IS NOT NULL AND u.github_owner IS NOT NULL AND u.github_repo IS NOT NULL)
        )
        AND EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM notified_eod_tasks e WHERE e.user_id = u.id AND e.task_date = $1)
    `, [today]);
    for (const u of users) {
      try {
        const vault = u.vault_provider === "google"
          ? new GoogleVaultAdapter(decrypt(u.google_token), u.google_folder_id, decryptOrNull(u.google_refresh_token), u.id)
          : new GithubVaultAdapter(decrypt(u.github_token), u.github_owner, u.github_repo, decryptOrNull(u.github_refresh_token), u.id);
        const tasks = await loadTasks(vault, today);
        const left = tasks.filter(t => !t.done).length;
        if (left > 0) {
          await sendPushToUser(u.id, {
            title: "Still open today",
            body: `${left} task${left === 1 ? "" : "s"} left for today — a quick look before the day ends?`,
            tag: `eod-${today}`,
            url: "/",
          });
        }
        // Mark the day done either way (0 left is still "handled"), so
        // this never re-queries a user's vault twice in one evening.
        await pool.query(
          "INSERT INTO notified_eod_tasks (user_id, task_date) VALUES ($1,$2) ON CONFLICT DO NOTHING",
          [u.id, today]
        );
      } catch (e: any) {
        console.error(`[eod-scheduler] user ${u.id} failed:`, e?.message || e);
      }
    }
  } catch (e: any) {
    console.error("[eod-scheduler] query failed:", e?.message || e);
  }
}

(async () => {
  try {
    await migrate();
  } catch (e) {
    console.error("❌ Could not reach the database. Check DATABASE_URL.", e);
    process.exit(1);
  }
  app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════╗
║   Mastiska — multi-tenant (Phase 1)      ║
╠══════════════════════════════════════════╣
║   Dashboard: http://localhost:${PORT}        ║
║   Each user brings their own vault + key ║
║   Push notifications: ${pushEnabled ? "enabled " : "disabled"}            ║
╚══════════════════════════════════════════╝
`);
    if (pushEnabled) {
      setInterval(checkDueReminders, 60_000);
      setInterval(checkEndOfDayTasks, 60_000);
    }
  });
})();