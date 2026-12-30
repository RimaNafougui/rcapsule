import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, GET as GET_ONE, PUT } from "@/app/api/outfits/[id]/route";
import { GET as GET_LIST, POST } from "@/app/api/outfits/route";
import { auth } from "@/auth";
import { cacheDel, cacheGet, cacheSet } from "@/lib/redis";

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
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  cacheDel: vi.fn(),
  outfitsKey: (id: string) => `outfits:${id}`,
  OUTFITS_TTL: 300,
}));
vi.mock("@/lib/ratelimit", () => ({
  apiLimiter: () => ({ limit }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method = "GET", body?: unknown, query = "") =>
  new Request(`https://example.com/api/outfits${query}`, {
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
  vi.mocked(cacheGet).mockResolvedValue(null);
  signInAs("alice");

  const coat = { id: "coat", name: "Coat", price: 100.1 };
  const boots = { id: "boots", name: "Boots", price: 50.2 };

  db.current = createFakeSupabase({
    Outfit: [
      {
        id: "alice-old",
        userId: "alice",
        name: "Winter",
        createdAt: "2026-01-01",
        // Stored out of order on purpose: the route sorts by layer.
        OutfitClothes: [
          { id: "oc2", layer: 1, clothes: boots },
          { id: "oc1", layer: 0, clothes: coat },
        ],
        WardrobeOutfit: [
          { id: "wo1", notes: "ski", wardrobe: { id: "w1", title: "Trip" } },
        ],
      },
      {
        id: "alice-new",
        userId: "alice",
        name: "Spring",
        createdAt: "2026-03-01",
      },
      { id: "bob-look", userId: "bob", name: "Bob", createdAt: "2026-02-01" },
    ],
    OutfitClothes: [
      { outfitId: "alice-old", clothesId: "coat", layer: 0 },
      { outfitId: "bob-look", clothesId: "bob-shirt", layer: 0 },
    ],
    WardrobeOutfit: [
      { outfitId: "alice-old", wardrobeId: "w1" },
      { outfitId: "bob-look", wardrobeId: "w2" },
    ],
  });
});

describe.each([
  ["GET /api/outfits", () => GET_LIST(request())],
  ["POST /api/outfits", () => POST(request("POST", { name: "Look" }))],
  ["GET /api/outfits/[id]", () => GET_ONE(request(), params("alice-old"))],
  [
    "PUT /api/outfits/[id]",
    () => PUT(request("PUT", { name: "New" }), params("alice-old")),
  ],
  [
    "DELETE /api/outfits/[id]",
    () => DELETE(request("DELETE"), params("alice-old")),
  ],
])("%s access", (_name, call) => {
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

describe("GET /api/outfits", () => {
  it("returns only the user's outfits, newest first, and caches them", async () => {
    const body = await (await GET_LIST(request())).json();

    expect(body.map((o: { id: string }) => o.id)).toEqual([
      "alice-new",
      "alice-old",
    ]);
    expect(body[1].itemCount).toBe(2);
    expect(body[1].clothes).toHaveLength(2);
    expect(cacheSet).toHaveBeenCalledWith("outfits:alice", body, 300);
  });

  it("serves the default page from the cache", async () => {
    vi.mocked(cacheGet).mockResolvedValue([{ id: "cached" }]);

    expect(await (await GET_LIST(request())).json()).toEqual([
      { id: "cached" },
    ]);
  });

  it("paginates without using the cache", async () => {
    const res = await GET_LIST(request("GET", undefined, "?limit=1&offset=1"));
    const body = await res.json();

    expect(body.map((o: { id: string }) => o.id)).toEqual(["alice-old"]);
    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it("returns 500 when the query fails", async () => {
    db.current.fail("Outfit", "select");
    expect((await GET_LIST(request())).status).toBe(500);
  });
});

describe("POST /api/outfits", () => {
  it("creates an outfit with its clothes in order", async () => {
    const res = await POST(
      request("POST", {
        name: "Interview",
        clothesIds: ["blazer", "trousers"],
        wardrobeIds: ["work"],
      }),
    );
    const outfit = await res.json();

    expect(res.status).toBe(201);
    expect(outfit).toMatchObject({ userId: "alice", isPublic: false });
    expect(
      db.current
        .rows("OutfitClothes")
        .filter((r) => r.outfitId === outfit.id)
        .map((r) => [r.clothesId, r.layer]),
    ).toEqual([
      ["blazer", 0],
      ["trousers", 1],
    ]);
    expect(db.current.rows("WardrobeOutfit").at(-1)).toMatchObject({
      wardrobeId: "work",
      outfitId: outfit.id,
    });
    expect(cacheDel).toHaveBeenCalledWith("outfits:alice");
  });

  it("rejects an outfit without a name", async () => {
    expect((await POST(request("POST", { name: "" }))).status).toBe(400);
    expect(db.current.rows("Outfit")).toHaveLength(3);
  });

  it("removes the new outfit if its clothes cannot be saved", async () => {
    db.current.fail("OutfitClothes", "insert");

    const res = await POST(
      request("POST", { name: "Broken", clothesIds: ["blazer"] }),
    );

    expect(res.status).toBe(500);
    expect(db.current.rows("Outfit")).toHaveLength(3);
  });

  it("still succeeds if only the collection link fails", async () => {
    db.current.fail("WardrobeOutfit", "insert");

    const res = await POST(
      request("POST", { name: "Look", wardrobeIds: ["work"] }),
    );

    expect(res.status).toBe(201);
  });

  it("returns 500 when the outfit cannot be saved", async () => {
    db.current.fail("Outfit", "insert");
    expect((await POST(request("POST", { name: "Look" }))).status).toBe(500);
  });
});

describe("GET /api/outfits/[id]", () => {
  it("returns clothes in layer order with the total value", async () => {
    const body = await (await GET_ONE(request(), params("alice-old"))).json();

    expect(body.clothes.map((c: { id: string }) => c.id)).toEqual([
      "coat",
      "boots",
    ]);
    expect(body.stats).toEqual({ totalValue: 150.3, itemCount: 2 });
    expect(body.wardrobes).toMatchObject([
      { id: "w1", title: "Trip", wardrobeOutfitId: "wo1", notes: "ski" },
    ]);
    expect(body).not.toHaveProperty("OutfitClothes");
  });

  it("handles an outfit with no clothes", async () => {
    const body = await (await GET_ONE(request(), params("alice-new"))).json();

    expect(body.stats).toEqual({ totalValue: 0, itemCount: 0 });
  });

  it("hides another user's outfit", async () => {
    expect((await GET_ONE(request(), params("bob-look"))).status).toBe(404);
  });
});

describe("PUT /api/outfits/[id]", () => {
  it("updates only the fields that were sent", async () => {
    const res = await PUT(
      request("PUT", { isFavorite: true }),
      params("alice-old"),
    );

    expect(res.status).toBe(200);
    expect(db.current.rows("Outfit")[0]).toMatchObject({
      name: "Winter",
      isFavorite: true,
    });
    expect(db.current.rows("OutfitClothes")).toHaveLength(2);
  });

  it("replaces clothes and collections", async () => {
    await PUT(
      request("PUT", { clothesIds: ["scarf", "hat"], wardrobeIds: ["w9"] }),
      params("alice-old"),
    );

    const mine = (table: string) =>
      db.current.rows(table).filter((r) => r.outfitId === "alice-old");

    expect(mine("OutfitClothes").map((r) => r.clothesId)).toEqual([
      "scarf",
      "hat",
    ]);
    expect(mine("WardrobeOutfit").map((r) => r.wardrobeId)).toEqual(["w9"]);
  });

  it("can empty an outfit", async () => {
    await PUT(
      request("PUT", { clothesIds: [], wardrobeIds: [] }),
      params("alice-old"),
    );

    expect(db.current.rows("OutfitClothes").map((r) => r.outfitId)).toEqual([
      "bob-look",
    ]);
    expect(db.current.rows("WardrobeOutfit").map((r) => r.outfitId)).toEqual([
      "bob-look",
    ]);
  });

  it("leaves another user's outfit unchanged", async () => {
    const res = await PUT(
      request("PUT", { name: "Hacked", clothesIds: [] }),
      params("bob-look"),
    );

    expect(res.status).toBe(404);
    expect(db.current.rows("Outfit")[2].name).toBe("Bob");
    expect(db.current.rows("OutfitClothes")).toHaveLength(2);
  });

  it("returns 500 when the update fails", async () => {
    db.current.fail("Outfit", "update");

    const res = await PUT(request("PUT", { name: "X" }), params("alice-old"));

    expect(res.status).toBe(500);
  });
});

describe("DELETE /api/outfits/[id]", () => {
  it("deletes the outfit and its links", async () => {
    const res = await DELETE(request("DELETE"), params("alice-old"));

    expect(res.status).toBe(200);
    expect(db.current.rows("Outfit").map((r) => r.id)).toEqual([
      "alice-new",
      "bob-look",
    ]);
    expect(db.current.rows("OutfitClothes")).toHaveLength(1);
    expect(db.current.rows("WardrobeOutfit")).toHaveLength(1);
  });

  it("leaves another user's outfit alone", async () => {
    const res = await DELETE(request("DELETE"), params("bob-look"));

    expect(res.status).toBe(404);
    expect(db.current.rows("Outfit")).toHaveLength(3);
    expect(db.current.rows("OutfitClothes")).toHaveLength(2);
  });

  it("returns 500 when the delete fails", async () => {
    db.current.fail("Outfit", "delete");

    const res = await DELETE(request("DELETE"), params("alice-old"));

    expect(res.status).toBe(500);
  });
});
