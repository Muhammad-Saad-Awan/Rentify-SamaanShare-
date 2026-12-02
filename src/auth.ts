import { PrismaAdapter } from "@auth/prisma-adapter";
import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";

import { authConfig } from "@/auth.config";
import { LOGIN_ROUTE } from "@/config/routes";
import { UserStatus } from "@/generated/prisma/enums";
import { verifyPassword } from "@/lib/auth/password";
import { isGoogleEnabled } from "@/lib/auth/providers";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, clientIpFrom } from "@/lib/rate-limit";
import { loginSchema, normalizeEmail } from "@/lib/validations/auth";

import type { Profile } from "next-auth";
import type { Provider } from "next-auth/providers";

/**
 * The application's Auth.js instance. Node runtime only.
 *
 * Import from here in Server Components, Server Actions, Route Handlers and
 * scripts. Do NOT import this into `src/middleware.ts` - it carries the Prisma
 * adapter and bcrypt, neither of which can run on the Edge. Middleware uses
 * `@/auth.config`.
 *
 * @example
 * import { auth } from "@/auth";
 * const session = await auth();
 * if (!session?.user) redirect("/login");
 */

/**
 * WHY PROVIDERS LIVE HERE AND NOT IN auth.config.ts
 * -------------------------------------------------
 * `authorize()` needs Prisma and bcrypt. Putting the Credentials provider in
 * the edge-safe config would drag both into the middleware bundle and break the
 * build. Middleware only ever *decodes* an existing token, so it needs no
 * provider list at all - `authConfig.providers` stays empty by design.
 */
/**
 * Sign-in attempts permitted per address per window.
 *
 * Ten a minute leaves room for genuine mistyping and typo-then-retry, while cutting a
 * stuffing run from thousands of guesses an hour to tens.
 */
const LOGIN_RATE_LIMIT = { limit: 10, windowMs: 60_000 };

const providers: Provider[] = [
  Credentials({
    /**
     * Shapes Auth.js's built-in sign-in page. Ours is a custom page, so this is
     * only a declaration of which fields arrive at `authorize()`.
     */
    credentials: {
      email: { label: "Email", type: "email" },
      password: { label: "Password", type: "password" },
    },

    /**
     * Returning `null` produces a generic `CredentialsSignin` error. That is
     * intentional for every failure mode below: a distinct message for "no such
     * user" would turn this form into an account-enumeration oracle.
     */
    async authorize(raw, request) {
      /**
       * Throttled before the password is even hashed.
       *
       * This endpoint is the credential-stuffing target, and every attempt costs a
       * full bcrypt comparison at cost 12 - deliberately, to equalise timing - which
       * makes an unthrottled login a CPU-exhaustion vector as well as a guessing one.
       *
       * Keyed on IP: there is no trustworthy account identity until the password
       * verifies, and keying on the submitted email would let an attacker reset their
       * own budget by varying it. Middleware cannot do this instead - its matcher
       * excludes `api/auth/*`, because guarding those routes breaks the OAuth
       * callback and the CSRF handshake.
       *
       * Returning null collapses into the same generic `CredentialsSignin` error as a
       * wrong password, which keeps this from becoming an oracle for "this address is
       * being targeted".
       */
      const ip = clientIpFrom(request.headers);

      if (!checkRateLimit(`login:${ip}`, LOGIN_RATE_LIMIT).allowed) {
        return null;
      }

      // Re-validated server-side. The browser's Zod check is a UX affordance;
      // this call is reachable by a hand-rolled POST.
      const parsed = loginSchema.safeParse(raw);

      if (!parsed.success) {
        return null;
      }

      const email = normalizeEmail(parsed.data.email);

      const user = await prisma.user.findUnique({
        where: { email },
        select: {
          id: true,
          name: true,
          email: true,
          image: true,
          avatarUrl: true,
          password: true,
          role: true,
          status: true,
          deletedAt: true,
          tokenVersion: true,
        },
      });

      // Note the deliberate absence of an early return. `verifyPassword`
      // accepts null and still burns a full bcrypt comparison, so a missing
      // account, a soft-deleted one and an OAuth-only one (no password set) all
      // take the same time as a wrong password.
      const passwordMatches = await verifyPassword(
        parsed.data.password,
        user?.deletedAt ? null : user?.password
      );

      if (!user || user.deletedAt || !passwordMatches) {
        return null;
      }

      // Account status is NOT checked here - the `signIn` callback below owns
      // that, so the rule is enforced identically for Google sign-ins.
      return {
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.avatarUrl ?? user.image,
        role: user.role,
        status: user.status,
        // Stamps the token with the generation current at sign-in. Read straight from
        // the row that was just fetched, so a password changed a moment ago is already
        // reflected - this sign-in is very often the one that follows such a change.
        tokenVersion: user.tokenVersion,
      };
    },
  }),
];

/**
 * Google is registered only when its credentials exist. An empty client ID does
 * not fail at boot - it fails opaquely when someone clicks the button - so the
 * provider and its button appear together or not at all.
 *
 * `allowDangerousEmailAccountLinking` is ON, and made safe by the `signIn`
 * callback below rather than trusted blindly. With it off, a member who
 * registered with a password and later clicked "Continue with Google" was
 * refused with "An account with this email already exists" - the most common
 * sign-in complaint. The callback enforces the two conditions that make linking
 * by email sound:
 *
 *   1. Google must report `email_verified`. Then whoever is signing in controls
 *      the inbox, which already lets them take the account by password reset -
 *      linking grants nothing the reset link does not.
 *   2. If the existing account's address was never verified, it may have been
 *      registered by someone else in advance ("pre-hijacking"). Linking then
 *      removes that password and revokes its sessions, exactly as a password
 *      reset would, so the earlier registrant keeps no way in.
 */
if (isGoogleEnabled()) {
  providers.push(
    Google({
      allowDangerousEmailAccountLinking: true,
      /**
       * Supplying `profile` REPLACES Auth.js's claim mapping rather than
       * extending it, so the default has to be reproduced here or its fields are
       * silently lost. Google ships no provider-specific mapping - it is
       * `type: "oidc"`, so `defaultProfile` in
       * `@auth/core/lib/utils/providers.js` handles it:
       *
       *   id:    sub
       *   name:  name ?? nickname ?? preferred_username
       *   email: email
       *   image: picture
       *
       * The `nickname` / `preferred_username` fallbacks are dropped: neither is
       * a Google OIDC claim, so they could never match.
       *
       * `id` is mapped but discarded - the adapter destructures it away
       * (`createUser: ({ id, ...data })`) so Prisma generates the cuid, and the
       * value survives only as `Account.providerAccountId`.
       */
      profile(profile) {
        return {
          id: profile.sub,
          name: profile.name,
          email: profile.email,

          /**
           * Typed as a required `string` by `GoogleProfile`, but the claim is
           * genuinely absent for accounts with no profile photo - so this can be
           * undefined at runtime despite what the type says. Normalised to null
           * rather than left undefined.
           */
          image: profile.picture ?? null,

          /**
           * Carries Google's `email_verified` claim forward. Note this value
           * does NOT reach the database by itself - Auth.js discards it (see
           * the `linkAccount` event below, which is what actually persists it).
           * Mapping it here keeps the claim-to-field translation in one typed
           * place rather than re-deriving it from raw claims later.
           *
           * Trusting the claim is safe because the issuer is Google and the
           * id_token signature was verified before this runs. It would not be
           * safe for a provider that lets users self-assert an address.
           */
          emailVerified: profile.email_verified ? new Date() : null,
        };
      },
    })
  );
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,

  providers,

  /**
   * Teaches Auth.js how to persist users, OAuth accounts and verification
   * tokens using our Prisma models (User, Account, Session, VerificationToken
   * in prisma/schema.prisma).
   *
   * Still required even though sessions are JWTs:
   *   - OAuth sign-in needs `Account` rows to link a Google identity to a User
   *   - email verification and password-reset flows need `VerificationToken`
   *   - a User row must exist for listings, bookings and reviews to reference
   *
   * The `Session` table stays empty under the JWT strategy. It is kept so the
   * schema remains a complete Auth.js schema and switching strategies later
   * needs no migration.
   *
   * The cast is needed because `@auth/prisma-adapter` types its argument as
   * `PrismaClient` from the `@prisma/client` package, while Prisma 7's
   * `prisma-client` generator emits our client to `src/generated/prisma`. The
   * two are structurally identical for the model delegates the adapter calls.
   */
  adapter: PrismaAdapter(prisma as never),

  callbacks: {
    ...authConfig.callbacks,

    /**
     * The single gate for "is this account allowed to sign in at all", applied
     * to every provider.
     *
     * IT MUST LOOK UP BY EMAIL, NOT BY ID. For OAuth, Auth.js runs this
     * callback *before* the adapter creates the user
     * (`@auth/core/lib/actions/callback/index.js` calls `handleAuthorized`
     * ahead of `handleLoginOrRegister`). On a first-ever Google sign-in `user`
     * is therefore the raw Google profile: `user.id` is Google's subject ID, not
     * a Prisma cuid, and no row exists yet. Keying on `id` would find nothing
     * and reject every new Google signup.
     *
     * So "no row" is a legitimate new user. Only an existing, unavailable row
     * is refused.
     */
    async signIn({ user, account, profile }) {
      if (!user.email) {
        // No email means we cannot identify the account, and every downstream
        // flow (verification, reset, notifications) assumes one.
        return `${LOGIN_ROUTE}?error=MissingEmail`;
      }

      const existing = await prisma.user.findUnique({
        where: { email: normalizeEmail(user.email) },
        select: {
          id: true,
          status: true,
          deletedAt: true,
          emailVerified: true,
        },
      });

      if (!existing) {
        return true;
      }

      // Soft-deleted accounts keep their row - and their unique email - so the
      // address cannot simply be re-registered.
      if (existing.deletedAt) {
        return `${LOGIN_ROUTE}?error=AccountUnavailable`;
      }

      if (existing.status !== UserStatus.ACTIVE) {
        return `${LOGIN_ROUTE}?error=AccountSuspended`;
      }

      if (account?.provider === "google") {
        return prepareGoogleLink(existing, account.providerAccountId, profile);
      }

      return true;
    },
  },

  events: {
    /**
     * Persists the provider's email verification, because nothing else will.
     *
     * Auth.js creates an OAuth user with `createUser({ ...profile,
     * emailVerified: null })` - the hardcoded null overwrites whatever the
     * provider's `profile()` returned for that field
     * (`@auth/core/lib/actions/callback/handle-login.js`). So `profile()` cannot
     * set it, no matter what it returns; this event is the first point at which
     * the row exists AND the mapped profile is still in hand.
     *
     * Fires only when a NEW Account row is linked, not on every sign-in: a
     * returning user is resolved by `getUserByAccount` and returns well before
     * this line.
     *
     * Keyed off `profile.emailVerified` rather than assuming any OAuth link
     * implies a verified address - that happens to hold for Google, but would be
     * wrong for a provider that does not verify.
     */
    async linkAccount({ user, profile }) {
      const verifiedAt = profile.emailVerified;

      if (!user.id || !verifiedAt) {
        return;
      }

      /**
       * `updateMany`, not `update`: it is a no-op rather than a throw when
       * nothing matches, which makes the `emailVerified: null` guard safe. That
       * guard also keeps this idempotent - linking a second provider later must
       * not overwrite the original verification timestamp.
       */
      await prisma.user.updateMany({
        where: { id: user.id, emailVerified: null },
        data: { emailVerified: verifiedAt },
      });
    },
  },

  /**
   * Surfaces Auth.js's internal logs in development (token contents, callback
   * order, adapter calls). Silent in production - these logs contain tokens.
   */
  debug: process.env.NODE_ENV === "development",
});

/**
 * Decides whether a Google sign-in may attach to the existing account that shares its email,
 * and makes the attachment safe when it may. Called from the `signIn` callback for an active
 * account; returns what that callback returns.
 *
 * Only the signed-out "new Google identity, existing email" case needs anything. Auth.js
 * consults `allowDangerousEmailAccountLinking` only there: an already-linked identity signs
 * straight in, and a signed-in member connecting Google from Settings is linked to their own
 * session regardless of email.
 */
async function prepareGoogleLink(
  existing: { id: string; emailVerified: Date | null },
  providerAccountId: string,
  profile: Profile | undefined
): Promise<true | string> {
  const linked = await prisma.account.findUnique({
    where: {
      provider_providerAccountId: { provider: "google", providerAccountId },
    },
    select: { id: true },
  });

  if (linked) {
    return true;
  }

  /**
   * Condition 1. Without a verified address, Google is only asserting an email someone typed,
   * which proves nothing about the inbox - the original reason linking was refused.
   */
  if (profile?.email_verified !== true) {
    return `${LOGIN_ROUTE}?error=GoogleEmailUnverified`;
  }

  /**
   * A member already signed in is linking from Settings: Auth.js attaches Google to THEIR
   * session, not to the account found by email, so nothing here may touch that account.
   */
  if (await auth()) {
    return true;
  }

  if (existing.emailVerified) {
    return true;
  }

  /**
   * Condition 2: the existing account never proved control of this address, and the person
   * signing in now just has. Treated as a password reset by the inbox's owner - the password
   * is removed (they can set one from Settings), every session issued so far is revoked, and
   * the address is marked verified because Google has just verified it.
   *
   * The guard on `emailVerified: null` keeps this from firing twice if two sign-ins race.
   */
  await prisma.user.updateMany({
    where: { id: existing.id, emailVerified: null },
    data: {
      password: null,
      emailVerified: new Date(),
      tokenVersion: { increment: 1 },
    },
  });

  return true;
}
