import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

import { handleStripeLoopsEvents } from "./loops-extension";

import { cacheGet, cacheSet } from "@/lib/redis";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2026-02-25.clover",
});

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);

// ─── Idempotency guard ────────────────────────────────────────────────────
// Stripe retries webhooks on failure. We deduplicate using Redis with a 24h TTL.
async function isEventProcessed(eventId: string): Promise<boolean> {
  const key = `stripe_event:${eventId}`;
  const existing = await cacheGet<boolean>(key);

  return existing === true;
}

async function markEventProcessed(eventId: string): Promise<void> {
  await cacheSet(`stripe_event:${eventId}`, true, 86400); // 24 hours
}

// ─── Helpers ──────────────────────────────────────────────────────────────

// Webhook payloads follow the endpoint's API version, which can differ from
// the SDK's. Since 2025-03-31 these fields live on the subscription items and
// on invoice.parent; older versions send them at the top level.
function getPeriodEnd(subscription: Stripe.Subscription): string | null {
  const seconds =
    subscription.items.data[0]?.current_period_end ??
    (subscription as { current_period_end?: number }).current_period_end;

  return seconds ? new Date(seconds * 1000).toISOString() : null;
}

function getInvoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const subscription =
    invoice.parent?.subscription_details?.subscription ??
    (invoice as { subscription?: string | { id: string } | null }).subscription;

  return typeof subscription === "string" ? subscription : subscription?.id;
}

// Database errors are thrown, not logged, so the handler returns 500 and
// Stripe redelivers the event instead of it being marked as processed.
async function findUserId(subscriptionId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from("User")
    .select("id")
    .eq("stripe_subscription_id", subscriptionId)
    .maybeSingle();

  if (error) throw new Error(`User lookup failed: ${error.message}`);

  return data?.id ?? null;
}

async function updateUser(userId: string, fields: Record<string, unknown>) {
  const { error } = await supabase.from("User").update(fields).eq("id", userId);

  if (error) throw new Error(`User update failed: ${error.message}`);
}

async function updateSubscription(
  userId: string,
  subscription: Stripe.Subscription,
  customerId?: string,
) {
  const isActive =
    subscription.status === "active" || subscription.status === "trialing";

  await updateUser(userId, {
    subscription_status: isActive ? "premium" : "free",
    ...(customerId ? { stripe_customer_id: customerId } : {}),
    stripe_subscription_id: subscription.id,
    subscription_period_end: getPeriodEnd(subscription),
  });
}

// ─── Handler ──────────────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature")!;

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET!,
    );
  } catch (err) {
    console.error("Webhook signature verification failed:", err);

    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Idempotency: skip already-processed events
  if (await isEventProcessed(event.id)) {
    return NextResponse.json({ received: true, skipped: true });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;

        const userId = session.metadata?.userId;
        const customerId = session.customer as string;
        const subscriptionId = session.subscription as string;

        if (!userId || !subscriptionId) {
          console.error("Missing userId or subscriptionId in checkout session");
          break;
        }

        const subscription =
          await stripe.subscriptions.retrieve(subscriptionId);

        await updateSubscription(userId, subscription, customerId);

        break;
      }

      case "customer.subscription.updated": {
        const subscription = event.data.object as Stripe.Subscription;
        const userId =
          subscription.metadata?.userId || (await findUserId(subscription.id));

        if (!userId) {
          console.error("No user found for subscription:", subscription.id);
          break;
        }

        await updateSubscription(userId, subscription);
        break;
      }

      case "customer.subscription.deleted": {
        const subscription = event.data.object as Stripe.Subscription;
        const userId = await findUserId(subscription.id);

        if (!userId) {
          console.error(
            "No user found for deleted subscription:",
            subscription.id,
          );
          break;
        }

        await updateUser(userId, {
          subscription_status: "free",
          subscription_period_end: null,
        });
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        const subscriptionId = getInvoiceSubscriptionId(invoice);

        if (!subscriptionId) break;

        const userId = await findUserId(subscriptionId);

        if (!userId) break;

        // Mark as past_due — don't immediately downgrade to free
        await updateUser(userId, { subscription_status: "past_due" });
        break;
      }
    }

    await handleStripeLoopsEvents(event);

    await markEventProcessed(event.id);
  } catch (err) {
    console.error("Error processing webhook:", err);

    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 },
    );
  }

  return NextResponse.json({ received: true });
}
