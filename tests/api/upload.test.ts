import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, POST } from "@/app/api/upload/route";
import { auth } from "@/auth";

import { createFakeSupabase, type FakeSupabase } from "../helpers/fake-supabase";

const { db, limit } = vi.hoisted(() => ({
  db: { current: null as unknown as FakeSupabase },
  limit: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServer: () => db.current.client,
}));
vi.mock("@/lib/ratelimit", () => ({
  apiLimiter: () => ({ limit }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));

const MB = 1024 * 1024;

// formData() is stubbed because the route only needs the parsed form, and
// building real multipart bodies would test the runtime instead of our code.
function upload(file: File | null, folder?: string) {
  const form = new FormData();

  if (file) form.set("file", file);
  if (folder) form.set("folder", folder);

  return POST({ formData: async () => form } as unknown as Request);
}
const image = (type = "image/png", size = 10) =>
  new File([new Uint8Array(size)], "photo.png", { type });
const remove = (path?: string) =>
  DELETE(
    new Request(
      `https://example.com/api/upload${path ? `?path=${encodeURIComponent(path)}` : ""}`,
      { method: "DELETE" },
    ),
  );
const signInAs = (id: string | null) =>
  vi
    .mocked(auth)
    .mockResolvedValue((id ? { user: { id } } : null) as never);

beforeEach(() => {
  vi.clearAllMocks();
  limit.mockResolvedValue({ success: true, reset: 0 });
  signInAs("alice");
  db.current = createFakeSupabase();
});

describe.each([
  ["POST", () => upload(image())],
  ["DELETE", () => remove("alice/clothes/a.png")],
])("%s /api/upload access", (_method, call) => {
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

describe("POST /api/upload", () => {
  it("stores the image in the user's own folder", async () => {
    const res = await upload(image("image/webp"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.path).toMatch(/^alice\/clothes\/.+\.png$/);
    expect(body.url).toContain(body.path);
    expect(db.current.uploads).toEqual([
      { path: body.path, contentType: "image/webp" },
    ]);
  });

  it("uses the requested folder", async () => {
    const body = await (await upload(image(), "outfits")).json();

    expect(body.path).toMatch(/^alice\/outfits\//);
  });

  it("requires a file", async () => {
    expect((await upload(null)).status).toBe(400);
  });

  it.each(["application/pdf", "image/svg+xml", "text/html"])(
    "rejects %s",
    async (type) => {
      expect((await upload(image(type))).status).toBe(400);
      expect(db.current.uploads).toHaveLength(0);
    },
  );

  it("accepts exactly 5 MB and rejects one byte more", async () => {
    expect((await upload(image("image/png", 5 * MB))).status).toBe(200);
    expect((await upload(image("image/png", 5 * MB + 1))).status).toBe(400);
  });

  it("returns 500 when storage fails", async () => {
    db.current.fail("storage", "upload");
    expect((await upload(image())).status).toBe(500);
  });
});

describe("DELETE /api/upload", () => {
  it("deletes the user's own file", async () => {
    expect((await remove("alice/clothes/a.png")).status).toBe(200);
    expect(db.current.removed).toEqual(["alice/clothes/a.png"]);
  });

  it("requires a path", async () => {
    expect((await remove()).status).toBe(400);
  });

  it("refuses to delete another user's file", async () => {
    expect((await remove("bob/clothes/b.png")).status).toBe(403);
    expect(db.current.removed).toHaveLength(0);
  });

  it("returns 500 when storage fails", async () => {
    db.current.fail("storage", "remove");
    expect((await remove("alice/clothes/a.png")).status).toBe(500);
  });
});
