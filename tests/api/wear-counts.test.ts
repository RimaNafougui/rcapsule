import * as Sentry from "@sentry/nextjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, POST, PUT } from "@/app/api/calendar/route";
import { POST as LOG_ITEMS } from "@/app/api/wear-log/route";
import { auth } from "@/auth";
import { cacheDel } from "@/lib/redis";

import { createFakeSupabase, type FakeSupabase } from "../helpers/fake-supabase";

const { db, limit } = vi.hoisted(() => ({
  db: { current: null as unknown as FakeSupabase },
  limit: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServer: () => db.current.client,
}));
vi.mock("@/lib/redis", () => ({
  cacheDel: vi.fn(),
  analyticsKey: (id: string) => `analytics:${id}`,
  ownedClothesKey: (id: string) => `owned:${id}`,
  clothesListKey: (id: string, status: string) => `list:${status}:${id}`,
  outfitsKey: (id: string) => `outfits:${id}`,
}));
vi.mock("@/lib/ratelimit", () => ({
  apiLimiter: () => ({ limit }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));

const url = "https://example.com/api/calendar";
const request = (method: string, body?: unknown, query = "") =>
  new Request(url + query, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const signInAs = (id: string | null) =>
  vi
    .mocked(auth)
    .mockResolvedValue((id ? { user: { id } } : null) as never);

const logOutfit = (date: string, outfitId = "alice-look") =>
  POST(request("POST", { date, outfitId }));
const moveOutfit = (from: string, to: string, outfitId = "alice-look") =>
  PUT(request("PUT", { originalDate: from, newDate: to, outfitId }));
const removeOutfit = (date: string, outfitId = "alice-look") =>
  DELETE(request("DELETE", undefined, `?outfitId=${outfitId}&date=${date}`));
const logItems = (items: unknown, date = "2026-12-01T09:00:00.000Z") =>
  LOG_ITEMS(request("POST", { items, date }));

const find = (table: string, id: string) =>
  db.current.rows(table).find((row) => row.id === id)!;

beforeEach(() => {
  vi.clearAllMocks();
  limit.mockResolvedValue({ success: true, reset: 0 });
  signInAs("alice");

  // Clothes uses lowercase column names in the real database; Outfit does not.
  const unworn = { timesworn: 0, lastwornat: null };

  db.current = createFakeSupabase({
    Clothes: [
      { id: "coat", userId: "alice", ...unworn },
      { id: "boots", userId: "alice", ...unworn },
      { id: "scarf", userId: "alice", ...unworn },
      { id: "bob-shirt", userId: "bob", timesworn: 1, lastwornat: "x" },
    ],
    Outfit: [
      { id: "alice-look", userId: "alice", timesWorn: 0, lastWornAt: null },
      { id: "bob-look", userId: "bob", timesWorn: 1, lastWornAt: "x" },
    ],
    OutfitClothes: [
      { outfitId: "alice-look", clothesId: "coat" },
      { outfitId: "alice-look", clothesId: "boots" },
      { outfitId: "bob-look", clothesId: "bob-shirt" },
    ],
    WearLog: [
      {
        id: "bob-log",
        userId: "bob",
        outfitId: "bob-look",
        clothesId: "bob-shirt",
        wornAt: "2026-11-01T12:00:00",
      },
    ],
  });
});

describe("logging an outfit in the calendar", () => {
  it("adds a wear to each item in the outfit and to no other item", async () => {
    expect((await logOutfit("2026-12-01")).status).toBe(200);

    for (const id of ["coat", "boots"]) {
      expect(find("Clothes", id)).toMatchObject({
        timesworn: 1,
        lastwornat: "2026-12-01T12:00:00",
      });
    }
    expect(find("Clothes", "scarf").timesworn).toBe(0);
  });

  it("counts each day and keeps the latest date, whatever the order", async () => {
    await logOutfit("2026-12-05");
    await logOutfit("2026-12-01");

    expect(find("Clothes", "coat")).toMatchObject({
      timesworn: 2,
      lastwornat: "2026-12-05T12:00:00",
    });
    expect(find("Outfit", "alice-look")).toMatchObject({
      timesWorn: 2,
      lastWornAt: "2026-12-05T12:00:00",
    });
  });

  it("refuses the same outfit twice on one day", async () => {
    await logOutfit("2026-12-01");

    expect((await logOutfit("2026-12-01")).status).toBe(400);
    expect(find("Clothes", "coat").timesworn).toBe(1);
  });

  it("clears the cached pages that show wear counts", async () => {
    await logOutfit("2026-12-01");

    expect(cacheDel).toHaveBeenCalledWith(
      "analytics:alice",
      "owned:alice",
      "list:owned:alice",
      "list:wishlist:alice",
      "outfits:alice",
    );
  });

  it("keeps the wear but reports it when a count cannot be saved", async () => {
    db.current.fail("Clothes", "update");

    expect((await logOutfit("2026-12-01")).status).toBe(200);
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});

describe("changing a logged outfit", () => {
  it("moves the last worn date when the log moves", async () => {
    await logOutfit("2026-12-01");
    await moveOutfit("2026-12-01", "2026-12-03");

    expect(find("Clothes", "coat")).toMatchObject({
      timesworn: 1,
      lastwornat: "2026-12-03T12:00:00",
    });
  });

  it("returns to zero when the only log is deleted", async () => {
    await logOutfit("2026-12-01");
    await removeOutfit("2026-12-01");

    expect(find("Clothes", "coat")).toMatchObject({
      timesworn: 0,
      lastwornat: null,
    });
    expect(find("Outfit", "alice-look").timesWorn).toBe(0);
  });
});

describe("logging items from an AI suggestion", () => {
  it("adds a wear to each item", async () => {
    expect((await logItems(["coat", "scarf"])).status).toBe(200);

    expect(find("Clothes", "coat").timesworn).toBe(1);
    expect(find("Clothes", "scarf").timesworn).toBe(1);
    expect(find("Clothes", "boots").timesworn).toBe(0);
  });

  it("counts one wear when an item is logged both ways on one day", async () => {
    await logOutfit("2026-12-01");
    await logItems(["coat"]);

    expect(find("Clothes", "coat").timesworn).toBe(1);
  });

  it("rejects a list that is missing", async () => {
    expect((await logItems(undefined)).status).toBe(400);
  });
});

describe("other people's wardrobes", () => {
  const bobIsUntouched = () => {
    expect(
      db.current.rows("WearLog").filter((log) => log.userId === "bob"),
    ).toEqual([
      expect.objectContaining({ id: "bob-log", wornAt: "2026-11-01T12:00:00" }),
    ]);
    expect(find("Clothes", "bob-shirt").timesworn).toBe(1);
    expect(find("Outfit", "bob-look").timesWorn).toBe(1);
  };

  it.each([
    ["log an outfit", () => logOutfit("2026-12-01", "bob-look")],
    ["move a log", () => moveOutfit("2026-11-01", "2026-11-02", "bob-look")],
    ["delete a log", () => removeOutfit("2026-11-01", "bob-look")],
    ["log an item", () => logItems(["coat", "bob-shirt"])],
  ])("cannot %s that belongs to someone else", async (_name, call) => {
    expect((await call()).status).toBe(404);
    expect(db.current.rows("WearLog")).toHaveLength(1);
    bobIsUntouched();
  });
});

describe.each([
  ["POST /api/calendar", () => logOutfit("2026-12-01")],
  ["PUT /api/calendar", () => moveOutfit("2026-12-01", "2026-12-02")],
  ["DELETE /api/calendar", () => removeOutfit("2026-12-01")],
  ["POST /api/wear-log", () => logItems(["coat"])],
])("%s access", (_name, call) => {
  it("returns 401 when signed out", async () => {
    signInAs(null);
    expect((await call()).status).toBe(401);
  });

  it("returns 429 when rate limited", async () => {
    limit.mockResolvedValue({ success: false, reset: 0 });
    expect((await call()).status).toBe(429);
  });
});
