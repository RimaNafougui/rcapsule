import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET as getCollection } from "@/app/api/users/[username]/collections/[slug]/route";
import { GET as getLook } from "@/app/api/users/[username]/looks/[id]/route";
import { auth } from "@/auth";

import { createFakeSupabase, type FakeSupabase } from "../helpers/fake-supabase";

const { db } = vi.hoisted(() => ({
  db: { current: null as unknown as FakeSupabase },
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServer: () => db.current.client,
}));
vi.mock("@/lib/ratelimit", () => ({
  publicLimiter: () => ({ limit: async () => ({ success: true, reset: 0 }) }),
  getIdentifier: () => "ip:test",
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));

function setup(showItemPrices: boolean, viewer: string | null) {
  const coat = {
    id: "coat",
    name: "Coat",
    price: 250,
    purchaseCurrency: "CAD",
  };

  vi.mocked(auth).mockResolvedValue(
    (viewer ? { user: { id: viewer } } : null) as never,
  );
  db.current = createFakeSupabase({
    User: [{ id: "ann", username: "ann", profilePublic: true, showItemPrices }],
    Outfit: [
      {
        id: "look",
        slug: "look",
        userId: "ann",
        isPublic: true,
        clothes: [{ id: "oc", clothes: coat }, { id: "gone", clothes: null }],
      },
    ],
    Wardrobe: [{ id: "w", slug: "trip", userId: "ann", isPublic: true }],
    WardrobeClothes: [{ wardrobeId: "w", clothes: coat }],
  });
}

async function look() {
  const res = await getLook(new Request("https://example.com"), {
    params: Promise.resolve({ username: "ann", id: "look" }),
  });

  expect(res.status).toBe(200);

  return (await res.json()).outfit.clothes[0].clothes;
}
async function collection() {
  const res = await getCollection(new Request("https://example.com"), {
    params: Promise.resolve({ username: "ann", slug: "trip" }),
  });

  expect(res.status).toBe(200);

  return (await res.json()).clothes[0];
}

beforeEach(() => vi.clearAllMocks());

describe.each([
  ["look", look],
  ["collection", collection],
])("prices in a public %s", (_name, load) => {
  it.each([null, "someone-else"])(
    "are left out of the response for viewer %j when hidden",
    async (viewer) => {
      setup(false, viewer);
      const item = await load();

      expect(item.name).toBe("Coat");
      expect(item).not.toHaveProperty("price");
      expect(item).not.toHaveProperty("purchaseCurrency");
    },
  );

  it("are included when the owner shares them", async () => {
    setup(true, null);
    expect((await load()).price).toBe(250);
  });

  it("are always visible to the owner", async () => {
    setup(false, "ann");
    expect((await load()).price).toBe(250);
  });
});
