import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, GET, PUT } from "@/app/api/clothes/[id]/route";
import { auth } from "@/auth";
import { cacheDel } from "@/lib/redis";

import { createFakeSupabase, type FakeSupabase } from "../helpers/fake-supabase";

const { db, limit } = vi.hoisted(() => ({
  db: { current: null as unknown as FakeSupabase },
  limit: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServer: () => db.current.client,
}));
vi.mock("@/lib/redis", () => ({
  cacheDel: vi.fn(),
  analyticsKey: (id: string) => `analytics:${id}`,
  ownedClothesKey: (id: string) => `owned:${id}`,
}));
vi.mock("@/lib/ratelimit", () => ({
  apiLimiter: () => ({ limit }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method = "GET", body?: unknown) =>
  new Request("https://example.com/api/clothes/x", {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const signInAs = (id: string | null) =>
  vi
    .mocked(auth)
    .mockResolvedValue((id ? { user: { id } } : null) as never);

beforeEach(() => {
  vi.clearAllMocks();
  limit.mockResolvedValue({ success: true, reset: 0 });
  signInAs("alice");
  db.current = createFakeSupabase({
    Clothes: [
      { id: "alice-coat", userId: "alice", name: "Coat", brand: "Aritzia" },
      { id: "bob-shirt", userId: "bob", name: "Shirt", price: 80 },
    ],
    WardrobeClothes: [
      { wardrobeId: "alice-capsule", clothesId: "alice-coat" },
      { wardrobeId: "bob-capsule", clothesId: "bob-shirt" },
    ],
    OutfitClothes: [
      { outfitId: "alice-look", clothesId: "alice-coat" },
      { outfitId: "bob-look", clothesId: "bob-shirt" },
    ],
  });
});

describe.each([
  ["GET", () => GET(request(), params("alice-coat"))],
  ["PUT", () => PUT(request("PUT", { name: "New" }), params("alice-coat"))],
  ["DELETE", () => DELETE(request("DELETE"), params("alice-coat"))],
])("%s /api/clothes/[id] access", (_method, call) => {
  it("returns 401 when signed out", async () => {
    signInAs(null);
    expect((await call()).status).toBe(401);
  });

  it("returns 429 when rate limited", async () => {
    limit.mockResolvedValue({ success: false, reset: 0 });
    expect((await call()).status).toBe(429);
  });

  it("returns 500 when something unexpected fails", async () => {
    vi.mocked(auth).mockRejectedValue(new Error("boom"));
    expect((await call()).status).toBe(500);
  });
});

describe("GET /api/clothes/[id]", () => {
  it("returns the user's own item", async () => {
    const res = await GET(request(), params("alice-coat"));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: "Coat" });
  });

  it("hides another user's item", async () => {
    expect((await GET(request(), params("bob-shirt"))).status).toBe(404);
  });
});

describe("PUT /api/clothes/[id]", () => {
  it("updates only the fields that were sent", async () => {
    const res = await PUT(
      request("PUT", { name: "Wool coat", price: "249.99" }),
      params("alice-coat"),
    );

    expect(res.status).toBe(200);
    expect(db.current.rows("Clothes")[0]).toMatchObject({
      name: "Wool coat",
      price: 249.99,
      brand: "Aritzia",
    });
    expect(cacheDel).toHaveBeenCalledWith("analytics:alice", "owned:alice");
  });

  it("clears empty optional fields and applies defaults", async () => {
    await PUT(
      request("PUT", {
        brand: "",
        price: null,
        tags: null,
        condition: null,
        purchaseCurrency: null,
        status: null,
      }),
      params("alice-coat"),
    );

    expect(db.current.rows("Clothes")[0]).toMatchObject({
      brand: null,
      price: null,
      tags: [],
      condition: "excellent",
      purchaseCurrency: "CAD",
      status: "owned",
    });
  });

  it("replaces the item's collections", async () => {
    await PUT(request("PUT", { wardrobeIds: ["travel"] }), params("alice-coat"));

    expect(
      db.current
        .rows("WardrobeClothes")
        .filter((r) => r.clothesId === "alice-coat")
        .map((r) => r.wardrobeId),
    ).toEqual(["travel"]);
  });

  it("rejects an invalid category", async () => {
    const res = await PUT(
      request("PUT", { category: "spaceship" }),
      params("alice-coat"),
    );

    expect(res.status).toBe(400);
  });

  it("leaves another user's item unchanged", async () => {
    const res = await PUT(
      request("PUT", { name: "Stolen", wardrobeIds: [] }),
      params("bob-shirt"),
    );

    expect(res.status).toBe(404);
    expect(db.current.rows("Clothes")[1].name).toBe("Shirt");
    expect(db.current.rows("WardrobeClothes")).toHaveLength(2);
  });
});

describe("DELETE /api/clothes/[id]", () => {
  it("deletes the item and its links to outfits and collections", async () => {
    const res = await DELETE(request("DELETE"), params("alice-coat"));

    expect(res.status).toBe(200);
    expect(db.current.rows("Clothes").map((r) => r.id)).toEqual(["bob-shirt"]);
    expect(db.current.rows("OutfitClothes").map((r) => r.outfitId)).toEqual([
      "bob-look",
    ]);
    expect(db.current.rows("WardrobeClothes").map((r) => r.wardrobeId)).toEqual(
      ["bob-capsule"],
    );
    expect(cacheDel).toHaveBeenCalled();
  });

  it("does not touch another user's outfits or collections", async () => {
    const res = await DELETE(request("DELETE"), params("bob-shirt"));

    expect(res.status).toBe(404);
    expect(db.current.rows("Clothes")).toHaveLength(2);
    expect(db.current.rows("OutfitClothes")).toHaveLength(2);
    expect(db.current.rows("WardrobeClothes")).toHaveLength(2);
  });
});
