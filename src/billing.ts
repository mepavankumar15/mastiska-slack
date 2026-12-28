// ── Billing: Dodo Payments checkout + webhook ──────────────────────
// Mastiska Plus is the one paid plan ($4/mo or $36/yr). This file never
// touches card details — it only ever creates a hosted checkout link,
// and later flips `users.plan` based on a signed webhook from Dodo.
import { Router, Request, Response } from "express";
import { pool } from "./db";
import { requireAuth, isAdmin } from "./auth";
import { dodo, createCheckoutSession, createPortalSession, PlanInterval } from "./lib/dodo";

export const billingRouter = Router();

// `req.rawBody` is captured by the `verify` callback on the global
// express.json() middleware (see server.ts) — signature verification
// needs the exact bytes Dodo sent, not a re-serialized copy of req.body.
type RawReq = Request & { rawBody?: Buffer };

function appUrlFrom(req: Request): string {
  // Render terminates TLS in front of us, so req.protocol is usually
  // "http" even though the real request was https — trust the proxy
  // header for the scheme, and fall back to the request host either way.
  const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "https";
  return process.env.APP_URL || `${proto}://${req.get("host")}`;
}

billingRouter.post("/checkout", requireAuth, async (req, res) => {
  try {
    const interval: PlanInterval = req.body?.interval === "yearly" ? "yearly" : "monthly";
    const url = await createCheckoutSession(req.user!, interval, appUrlFrom(req));
    res.json({ ok: true, checkoutUrl: url });
  } catch (e: any) {
    console.error("Dodo checkout session failed:", e?.message || e);
    res.status(500).json({ error: "Could not start checkout. Try again in a moment." });
  }
});

billingRouter.post("/portal", requireAuth, async (req, res) => {
  try {
    const customerId = req.user!.dodo_customer_id;
    if (!customerId) { res.status(404).json({ error: "No subscription on file yet" }); return; }
    const url = await createPortalSession(customerId, appUrlFrom(req) + "/?section=settings");
    res.json({ ok: true, portalUrl: url });
  } catch (e: any) {
    console.error("Dodo portal session failed:", e?.message || e);
    res.status(500).json({ error: "Could not open the subscription portal. Try again in a moment." });
  }
});

// Manual plan override for the app owner — comps a Plus plan (or revokes
// one) without going through Dodo at all. Gated by ADMIN_EMAILS, not a
// real roles system; see isAdmin() in auth.ts.
billingRouter.post("/admin/grant", requireAuth, async (req, res) => {
  if (!isAdmin(req.user!)) { res.status(403).json({ error: "Not allowed" }); return; }
  const email = String(req.body?.email || "").trim().toLowerCase();
  const plan = req.body?.plan === "plus" ? "plus" : "free";
  if (!email) { res.status(400).json({ error: "Enter an email" }); return; }
  const r = await pool.query(
    `UPDATE users SET plan = $1, plan_interval = CASE WHEN $1 = 'plus' THEN COALESCE(plan_interval, 'yearly') ELSE NULL END,
     plan_renews_at = CASE WHEN $1 = 'plus' THEN plan_renews_at ELSE NULL END
     WHERE email = $2 RETURNING email, plan`,
    [plan, email]
  );
  if (!r.rows[0]) { res.status(404).json({ error: "No account with that email" }); return; }
  res.json({ ok: true, email: r.rows[0].email, plan: r.rows[0].plan });
});

// Which plan interval a given Dodo product id corresponds to, so the
// webhook can record it without guessing from the price amount.
function intervalForProduct(productId: string): PlanInterval | null {
  if (productId === process.env.DODO_PRICE_MONTHLY) return "monthly";
  if (productId === process.env.DODO_PRICE_YEARLY) return "yearly";
  return null;
}

billingRouter.post("/webhook", async (req, res) => {
  const raw = (req as RawReq).rawBody;
  if (!raw) { res.status(400).json({ error: "Missing raw body" }); return; }

  let event: any;
  try {
    event = dodo.webhooks.unwrap(raw.toString("utf8"), { headers: req.headers as Record<string, string> });
  } catch (e: any) {
    console.warn("Dodo webhook signature check failed:", e?.message || e);
    res.status(401).json({ error: "Invalid signature" });
    return;
  }

  // Always 200 once verified, even if we don't act on this particular
  // event type — Dodo retries non-2xx responses for up to ~35 minutes,
  // and an event we don't handle isn't a delivery failure.
  try {
    const type: string = event.type;
    const data = event.data || {};
    const email: string | undefined = data?.customer?.email;
    const userId: string | undefined = data?.metadata?.user_id;

    const findUser = async () => {
      if (userId) {
        const r = await pool.query("SELECT id FROM users WHERE id = $1", [Number(userId)]);
        if (r.rows[0]) return r.rows[0].id as number;
      }
      if (email) {
        const r = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
        if (r.rows[0]) return r.rows[0].id as number;
      }
      return null;
    };

    if (type === "subscription.active" || type === "subscription.renewed") {
      const uid = await findUser();
      if (uid) {
        const interval = intervalForProduct(data.product_id) || null;
        await pool.query(
          `UPDATE users SET plan = 'plus', plan_interval = COALESCE($1, plan_interval),
           plan_renews_at = $2, dodo_customer_id = $3, dodo_subscription_id = $4
           WHERE id = $5`,
          [interval, data.next_billing_date || null, data.customer?.customer_id || null, data.subscription_id || null, uid]
        );
      } else {
        console.warn(`Dodo webhook ${type}: no matching user for email=${email} user_id=${userId}`);
      }
    } else if (
      type === "subscription.cancelled" ||
      type === "subscription.expired" ||
      type === "subscription.on_hold" ||
      type === "subscription.failed"
    ) {
      const uid = await findUser();
      if (uid) {
        await pool.query("UPDATE users SET plan = 'free', plan_interval = NULL, plan_renews_at = NULL WHERE id = $1", [uid]);
      }
    }
    // payment.succeeded and anything else: no plan change needed — the
    // paired subscription.* event (if any) already handled it above.
  } catch (e: any) {
    // Still acknowledge receipt — we verified the signature, so this is
    // our bug to fix from the logs, not something Dodo should retry on.
    console.error("Dodo webhook handling error:", e?.message || e);
  }

  res.json({ ok: true });
});