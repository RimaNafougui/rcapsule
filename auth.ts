import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";
import Credentials from "next-auth/providers/credentials";
import { createClient } from "@supabase/supabase-js";

import { asUserId } from "@/types/branded";
import { authorizeCredentials } from "@/lib/auth/credentials";
import { syncContact } from "@/lib/email/loops";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);

export const { auth, handlers, signIn, signOut } = NextAuth({
  session: { strategy: "jwt" },
  providers: [
    Google({
      clientId: process.env.AUTH_GOOGLE_ID!,
      clientSecret: process.env.AUTH_GOOGLE_SECRET!,
    }),
    GitHub({
      clientId: process.env.AUTH_GITHUB_ID!,
      clientSecret: process.env.AUTH_GITHUB_SECRET!,
    }),
    Credentials({
      credentials: {
        identifier: { label: "Email or Username", type: "text" },
        password: { label: "Password", type: "password" },
      },
      authorize: authorizeCredentials,
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile: _profile }) {
      if (account?.provider === "github" || account?.provider === "google") {
        try {
          const { data: existingUser } = await supabase
            .from("User")
            .select("id, name, image")
            .eq("email", user.email!)
            .single();

          let userId: any;

          if (existingUser) {
            userId = existingUser.id;

            if (!existingUser.name && user.name) {
              await supabase
                .from("User")
                .update({
                  name: user.name,
                  image: user.image,
                  updatedAt: new Date().toISOString(),
                })
                .eq("id", userId);
            }
          } else {
            userId = user.id;
            await supabase.from("User").insert({
              id: userId,
              email: user.email!,
              name: user.name,
              image: user.image,
              emailVerified: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });
          }

          const { error: accountError } = await supabase.from("Account").upsert(
            {
              userId: userId,
              type: account.type,
              provider: account.provider,
              providerAccountId: account.providerAccountId,
              refresh_token: account.refresh_token,
              access_token: account.access_token,
              expires_at: account.expires_at,
              token_type: account.token_type,
              scope: account.scope,
              id_token: account.id_token,
              session_state: account.session_state,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            {
              onConflict: "provider,providerAccountId",
            },
          );

          if (accountError) {
            console.error("Error linking account:", accountError);

            return false;
          }

          user.id = userId;

          syncContact({
            email: user.email!,
            firstName: user.name?.split(" ")[0],
            userId: String(userId),
            planTier: "free",
            signedUpAt: new Date().toISOString(),
          }).catch(() => {});

          return true;
        } catch (error) {
          console.error("Error in signIn callback:", error);

          return false;
        }
      }

      return true;
    },
    async jwt({ token, user, trigger, session }) {
      // Initial sign-in: populate token from the user object
      if (user) {
        token.id = user.id;
        token.email = user.email;
        token.name = user.name;
        token.picture = user.image;
      }

      // Explicit session update (e.g. after profile edit)
      if (trigger === "update" && session) {
        token.name = session.user.name;
        token.picture = session.user.image;

        return token;
      }

      // Fetch role (and sync name/image) only once per session — when role
      // is not yet stored in the token. Avoids a DB round-trip on every request.
      if (token.id && token.role === undefined) {
        try {
          const { data: userData } = await supabase
            .from("User")
            .select("name, image, role")
            .eq("id", token.id as string)
            .single();

          if (userData) {
            token.name = userData.name;
            token.picture = userData.image;
            token.role = userData.role ?? "user";
          }
        } catch (error) {
          console.error("Error fetching user data in JWT callback:", error);
          token.role = "user";
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = asUserId(token.id as string);
        session.user.name = token.name as string;
        session.user.image = token.picture as string;
        session.user.role = (token.role as string) ?? "user";
      }

      return session;
    },
  },
  pages: {
    signIn: "/login",
  },
  trustHost: true,
});
