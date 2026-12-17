import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { http, HttpResponse } from "msw";
import Stripe from "stripe";

import { server } from "../mocks/server";

const env = vi.hoisted(() => {
  const values = {
    secret: "whsec_test_fake",
    supabaseUrl: "https://test.supabase.co",
  };

  // The route builds its Stripe and Supabase clients at import time
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  process.env.STRIPE_WEBHOOK_SECRET = values.secret;
  process.env.NEXT_PUBLIC_SUPABASE_URL = values.supabaseUrl;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";

  return values;
});

const cache = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/lib/redis", () => ({
  cacheGet: async (key: string) => cache.get(key) ?? null,
  cacheSet: async (key: string, value: unknown) => {
    cache.set(key, value);
  },
}));

// Same Stripe client, but over fetch: MSW cannot complete the TLS handshake
// that Stripe's default Node transport waits for.
vi.mock("stripe", async (importOriginal) => {
  const { default: RealStripe } = await importOriginal<typeof import("stripe")>();

  return {
    default: class extends RealStripe {
      constructor(key: string, config?: Stripe.StripeConfig) {
        super(key, {
          ...config,
          // Resolve fetch per call: MSW patches it after this client is built
          httpClient: RealStripe.createFetchHttpClient(
            (url: string, init?: RequestInit) => fetch(url, init),
          ),
        });
      }
    },
  };
});

// Billing emails are out of scope here
vi.mock("@/app/api/webhooks/stripe/loops-extension", () => ({
  handleStripeLoopsEvents: async () => {},
}));

import { POST } from "@/app/api/webhooks/stripe/route";

const USER_TABLE = `${env.supabaseUrl}/rest/v1/User`;
const PERIOD_END = 1_800_000_000;
const PERIOD_END_ISO = new Date(PERIOD_END * 1000).toISOString();

const stripe = new Stripe("sk_test_fake");

let updates: Record<string, unknown>[];
let failUpdates: boolean;
let failLookups: boolean;
let userRows: { id: string }[];

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    object: "subscription",
    status: "active",
    metadata: {},
    items: {
      object: "list",
      data: [{ id: "si_1", current_period_end: PERIOD_END }],
    },
    ...overrides,
  };
}

function send(type: string, object: unknown, secret = env.secret) {
  const payload = JSON.stringify({
    id: "evt_1",
    object: "event",
    type,
    data: { object },
  });

  return POST(
    new NextRequest("https://rcapsule.com/api/webhooks/stripe", {
      method: "POST",
      headers: {
        "stripe-signature": stripe.webhooks.generateTestHeaderString({
          payload,
          secret,
        }),
      },
      body: payload,
    }),
  );
}

const completedCheckout = {
  id: "cs_1",
  object: "checkout.session",
  metadata: { userId: "user-123" },
  customer: "cus_1",
  subscription: "sub_1",
};

beforeEach(() => {
  cache.clear();
  updates = [];
  failUpdates = false;
  failLookups = false;
  userRows = [{ id: "user-123" }];
  vi.spyOn(console, "error").mockImplementation(() => {});

  server.use(
    http.get("https://api.stripe.com/v1/subscriptions/sub_1", () =>
      HttpResponse.json(subscription()),
    ),
    http.get(USER_TABLE, ({ request }) => {
      if (failLookups) {
        return HttpResponse.json({ message: "db down" }, { status: 500 });
      }
      // PostgREST's contract for .single(): one object, or 406 on no match
      if (request.headers.get("accept")?.includes("vnd.pgrst.object")) {
        return userRows.length === 1
          ? HttpResponse.json(userRows[0])
          : HttpResponse.json({ code: "PGRST116" }, { status: 406 });
      }

      return HttpResponse.json(userRows);
    }),
    http.patch(USER_TABLE, async ({ request }) => {
      if (failUpdates) {
        return HttpResponse.json({ message: "db down" }, { status: 500 });
      }
      updates.push((await request.json()) as Record<string, unknown>);

      return new HttpResponse(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/webhooks/stripe", () => {
  it("rejects an event signed with the wrong secret", async () => {
    const res = await send(
      "checkout.session.completed",
      completedCheckout,
      "whsec_wrong",
    );

    expect(res.status).toBe(400);
    expect(updates).toEqual([]);
  });

  it("upgrades the user and stores the period end after checkout", async () => {
    const res = await send("checkout.session.completed", completedCheckout);

    expect(res.status).toBe(200);
    expect(updates).toEqual([
      {
        subscription_status: "premium",
        stripe_customer_id: "cus_1",
        stripe_subscription_id: "sub_1",
        subscription_period_end: PERIOD_END_ISO,
      },
    ]);
  });

  it("applies a redelivered event only once", async () => {
    await send("checkout.session.completed", completedCheckout);
    const res = await send("checkout.session.completed", completedCheckout);

    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
  });

  it("applies the upgrade on retry when the first database write failed", async () => {
    failUpdates = true;
    const first = await send("checkout.session.completed", completedCheckout);

    failUpdates = false;
    const retry = await send("checkout.session.completed", completedCheckout);

    expect(first.status).toBe(500);
    expect(retry.status).toBe(200);
    expect(updates).toHaveLength(1);
  });

  // Webhook payloads follow the endpoint's API version, which can be older
  // than the SDK's, so the pre-2025 location must keep working.
  it("reads the period end from older API versions", async () => {
    await send(
      "customer.subscription.updated",
      subscription({
        current_period_end: PERIOD_END,
        items: { object: "list", data: [{ id: "si_1" }] },
      }),
    );

    expect(updates[0]?.subscription_period_end).toBe(PERIOD_END_ISO);
  });

  it.each([
    ["customer.subscription.updated", subscription()],
    ["customer.subscription.deleted", subscription({ status: "canceled" })],
    [
      "invoice.payment_failed",
      {
        id: "in_1",
        object: "invoice",
        parent: { subscription_details: { subscription: "sub_1" } },
      },
    ],
  ])("asks Stripe to retry %s when the user lookup fails", async (type, object) => {
    failLookups = true;
    const res = await send(type, object);

    expect(res.status).toBe(500);
  });

  it.each([
    ["customer.subscription.deleted", subscription({ status: "canceled" })],
    [
      "invoice.payment_failed",
      {
        id: "in_1",
        object: "invoice",
        parent: { subscription_details: { subscription: "sub_1" } },
      },
    ],
  ])("asks Stripe to retry %s when the update fails", async (type, object) => {
    failUpdates = true;
    const res = await send(type, object);

    expect(res.status).toBe(500);
  });

  it("acknowledges an event for a subscription we do not know", async () => {
    userRows = [];
    const res = await send("customer.subscription.updated", subscription());

    expect(res.status).toBe(200);
    expect(updates).toEqual([]);
  });

  it("downgrades the user when the subscription is deleted", async () => {
    await send(
      "customer.subscription.deleted",
      subscription({ status: "canceled" }),
    );

    expect(updates).toEqual([
      { subscription_status: "free", subscription_period_end: null },
    ]);
  });

  it.each([
    [
      "current",
      { parent: { subscription_details: { subscription: "sub_1" } } },
    ],
    ["older", { subscription: "sub_1" }],
  ])(
    "marks the user past_due on a failed payment (%s API version)",
    async (_version, fields) => {
      await send("invoice.payment_failed", {
        id: "in_1",
        object: "invoice",
        ...fields,
      });

      expect(updates).toEqual([{ subscription_status: "past_due" }]);
    },
  );
});
