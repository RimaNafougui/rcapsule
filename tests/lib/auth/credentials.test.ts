import { beforeEach, describe, expect, it, vi } from "vitest";

import { authorizeCredentials } from "@/lib/auth/credentials";

import {
  createFakeSupabase,
  type FakeSupabase,
} from "../../helpers/fake-supabase";

const { db, ipLimit, accountLimit, signIn } = vi.hoisted(() => ({
  db: { current: null as unknown as FakeSupabase },
  ipLimit: vi.fn(),
  accountLimit: vi.fn(),
  signIn: vi.fn(),
}));

vi.mock("next-auth", () => ({
  CredentialsSignin: class extends Error {
    code = "credentials";
  },
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ auth: { signInWithPassword: signIn } }),
}));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServer: () => db.current.client,
}));
vi.mock("@/lib/ratelimit", () => ({
  loginIpLimiter: () => ({ limit: ipLimit }),
  loginAccountLimiter: () => ({ limit: accountLimit }),
  getIdentifier: (req: Request) => `ip:${req.headers.get("x-forwarded-for")}`,
}));

const attempt = (identifier: unknown, password: unknown = "pw") =>
  authorizeCredentials(
    { identifier, password },
    new Request("https://example.com", {
      headers: { "x-forwarded-for": "203.0.113.7" },
    }),
  );
const rejected = { data: { user: null }, error: { message: "" } };

beforeEach(() => {
  vi.clearAllMocks();
  ipLimit.mockResolvedValue({ success: true });
  accountLimit.mockResolvedValue({ success: true });
  signIn.mockImplementation(async ({ email, password }) =>
    email === "ann@test.com" && password === "pw"
      ? { data: { user: { id: "u1", email, user_metadata: {} } }, error: null }
      : { ...rejected, error: { message: "Invalid login credentials" } },
  );
  db.current = createFakeSupabase({
    User: [
      { id: "u1", email: "ann@test.com", username: "ann_b", name: "Ann" },
      { id: "u2", email: "other@test.com", username: "annXb", name: "Other" },
    ],
  });
});

describe("authorizeCredentials", () => {
  it.each(["ann@test.com", "ANN@test.com", "ann_b", "ANN_B", " ann_b ", "@ann_b"])(
    "logs in with %j",
    async (identifier) => {
      expect(await attempt(identifier)).toMatchObject({ id: "u1" });
    },
  );

  it("gives the same answer for a wrong password and an unknown account", async () => {
    for (const [identifier, password] of [
      ["ann@test.com", "wrong"],
      ["ann_b", "wrong"],
      ["nobody@test.com", "pw"],
      ["nobody", "pw"],
    ]) {
      await expect(attempt(identifier, password)).rejects.toMatchObject({
        code: "InvalidLogin",
      });
    }
    // Every path does a password check, so timing doesn't give it away either.
    expect(signIn).toHaveBeenCalledTimes(4);
  });

  it.each(["%", "ann%", "ann*", "a,b"])(
    "does not treat %j as a username pattern",
    async (identifier) => {
      await expect(attempt(identifier)).rejects.toMatchObject({
        code: "InvalidLogin",
      });
    },
  );

  it("stops an IP that has made too many attempts", async () => {
    ipLimit.mockResolvedValue({ success: false });

    await expect(attempt("ann@test.com")).rejects.toMatchObject({
      code: "TooManyAttempts",
    });
    expect(ipLimit).toHaveBeenCalledWith("login:ip:203.0.113.7");
    expect(signIn).not.toHaveBeenCalled();
  });

  it("stops attempts on one account, even with the right password", async () => {
    accountLimit.mockResolvedValue({ success: false });

    await expect(attempt("ann@test.com")).rejects.toMatchObject({
      code: "TooManyAttempts",
    });
    expect(signIn).not.toHaveBeenCalled();
  });

  it("shares one account limit between email and username", async () => {
    await attempt("ANN@test.com");
    await attempt("ann_b");

    expect(accountLimit.mock.calls).toEqual([
      ["login:account:ann@test.com"],
      ["login:account:ann@test.com"],
    ]);
  });

  it("still allows login if the rate limiter is down", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    ipLimit.mockRejectedValue(new Error("redis down"));
    accountLimit.mockRejectedValue(new Error("redis down"));

    expect(await attempt("ann@test.com")).toMatchObject({ id: "u1" });
    expect(logged).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });

  it("tells a user whose email is not verified", async () => {
    signIn.mockResolvedValue({
      ...rejected,
      error: { message: "Email not confirmed" },
    });

    await expect(attempt("ann@test.com")).rejects.toMatchObject({
      code: "EmailNotVerified",
    });
  });

  it("falls back to the auth account when there is no profile yet", async () => {
    db.current = createFakeSupabase();

    expect(await attempt("ann@test.com")).toEqual({
      id: "u1",
      email: "ann@test.com",
      name: null,
      image: null,
    });
  });

  it.each([
    [undefined, "pw"],
    ["", "pw"],
    ["ann@test.com", ""],
    [{ a: 1 }, "pw"],
  ])("rejects incomplete input %j / %j", async (identifier, password) => {
    expect(await attempt(identifier, password)).toBeNull();
    expect(ipLimit).not.toHaveBeenCalled();
  });

  it("returns null on an unexpected provider error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    signIn.mockResolvedValueOnce({ ...rejected, error: { message: "503" } });
    expect(await attempt("ann@test.com")).toBeNull();
    signIn.mockRejectedValueOnce(new Error("network"));
    expect(await attempt("ann@test.com")).toBeNull();
    logged.mockRestore();
  });
});
