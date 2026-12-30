import { createClient } from "@supabase/supabase-js";
import { CredentialsSignin } from "next-auth";

import {
  getIdentifier,
  loginAccountLimiter,
  loginIpLimiter,
} from "@/lib/ratelimit";
import { getSupabaseServer } from "@/lib/supabase-server";

class EmailNotVerifiedError extends CredentialsSignin {
  code = "EmailNotVerified";
}

// One error for both "no such account" and "wrong password", so the login form
// cannot be used to find out who has an account.
class InvalidLoginError extends CredentialsSignin {
  code = "InvalidLogin";
}

class TooManyAttemptsError extends CredentialsSignin {
  code = "TooManyAttempts";
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
// Used when a username has no account, so that path still does a password check
// and takes a similar time to a real one.
const UNKNOWN_ACCOUNT_EMAIL = "unknown-account@example.invalid";

async function enforceLimit(
  limiter: () => ReturnType<typeof loginIpLimiter>,
  key: string,
) {
  let allowed = true;

  try {
    allowed = (await limiter().limit(key)).success;
  } catch (error) {
    // A Redis outage should not lock every user out.
    console.error("[login] rate limiter unavailable:", error);
  }

  if (!allowed) throw new TooManyAttemptsError();
}

async function resolveEmail(identifier: string): Promise<string | null> {
  if (identifier.includes("@")) return identifier.toLowerCase();
  if (!USERNAME_PATTERN.test(identifier)) return null;

  const { data } = await getSupabaseServer()
    .from("User")
    .select("email")
    // "_" is a wildcard in ilike, so escape it to match the exact username.
    .ilike("username", identifier.replace(/_/g, "\\_"))
    .maybeSingle();

  return data?.email ?? null;
}

export async function authorizeCredentials(
  credentials: Partial<Record<string, unknown>>,
  request: Request,
) {
  const { identifier: rawIdentifier, password } = credentials;

  if (typeof rawIdentifier !== "string" || typeof password !== "string") {
    return null;
  }

  // The login form suggests "@username", so accept a leading "@".
  const identifier = rawIdentifier.trim().replace(/^@/, "");

  if (!identifier || !password) return null;

  await enforceLimit(loginIpLimiter, `login:${getIdentifier(request)}`);

  try {
    const email = await resolveEmail(identifier);

    // Keyed on the account, so attempts by email and by username share a limit.
    await enforceLimit(
      loginAccountLimiter,
      `login:account:${(email ?? identifier).toLowerCase()}`,
    );

    // A separate client: signing in on the shared one would replace its
    // service-role session with this user's.
    const authClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } },
    );
    const { data, error } = await authClient.auth.signInWithPassword({
      email: email ?? UNKNOWN_ACCOUNT_EMAIL,
      password,
    });

    if (error) {
      if (error.message.includes("Email not confirmed")) {
        throw new EmailNotVerifiedError();
      }
      if (
        error.message.includes("Invalid login credentials") ||
        error.message.includes("invalid_credentials")
      ) {
        throw new InvalidLoginError();
      }

      return null;
    }

    if (!data.user) return null;

    const { data: existingUser } = await getSupabaseServer()
      .from("User")
      .select("id, email, name, image")
      .eq("email", data.user.email!)
      .maybeSingle();

    if (existingUser) return existingUser;

    return {
      id: data.user.id,
      email: data.user.email!,
      name: data.user.user_metadata?.name || null,
      image: data.user.user_metadata?.image || null,
    };
  } catch (error) {
    if (error instanceof CredentialsSignin) throw error;
    console.error("Authorization error:", error);

    return null;
  }
}
