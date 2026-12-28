// ── Dodo Payments integration ──────────────────────────────────────
// One paid plan — Mastiska Plus, $4/month or $36/year — sold through a
// hosted Dodo checkout session. We never touch card details ourselves;
// Dodo tells us what happened via webhook, and we only ever flip one
// column (`users.plan`) based on that.
import DodoPayments from "dodopayments";
import type { UserRow } from "../db";

const ENVIRONMENT = (process.env.DODO_ENVIRONMENT === "live_mode" ? "live_mode" : "test_mode") as
  | "test_mode"
  | "live_mode";

export const dodo = new DodoPayments({
  bearerToken: process.env.DODO_PAYMENTS_API_KEY,
  environment: ENVIRONMENT,
  webhookKey: process.env.DODO_PAYMENTS_WEBHOOK_KEY,
} as any);

export const DODO_CONFIGURED = !!process.env.DODO_PAYMENTS_API_KEY;

export type PlanInterval = "monthly" | "yearly";

function priceIdFor(interval: PlanInterval): string {
  const id = interval === "yearly" ? process.env.DODO_PRICE_YEARLY : process.env.DODO_PRICE_MONTHLY;
  if (!id) throw new Error(`DODO_PRICE_${interval.toUpperCase()} is not set`);
  return id;
}

// Builds a one-time, single-use hosted checkout link for the given plan.
// Dodo collects the card, creates the subscription, and redirects back —
// the actual plan upgrade happens later, off the webhook, not this call.
export async function createCheckoutSession(
  user: Pick<UserRow, "id" | "email" | "name">,
  interval: PlanInterval,
  appUrl: string
): Promise<string> {
  const session = await dodo.checkoutSessions.create({
    product_cart: [{ product_id: priceIdFor(interval), quantity: 1 }],
    customer: { email: user.email, name: user.name || user.email },
    return_url: `${appUrl}/?billing=success`,
    metadata: { user_id: String(user.id), interval },
  } as any);
  return (session as any).checkout_url;
}

// A link into Dodo's own hosted customer portal, where a Plus subscriber
// can update their card, see invoices, or cancel — all without us having
// to build or maintain any of that ourselves.
export async function createPortalSession(customerId: string, returnUrl: string): Promise<string> {
  const session = await dodo.customers.customerPortal.create(customerId, { return_url: returnUrl });
  return session.link;
}