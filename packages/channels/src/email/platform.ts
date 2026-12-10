import { DB } from "@repo/persistence/db/effect";
import { member, organization, user } from "@repo/persistence/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Config, Data, Effect, Option } from "effect";
import { createCustomDomain } from "./custom-domain/lifecycle";
import { tryParseEmailFrom } from "./sender";

/** Relayit HQ's slug, where the platform's admins open it in the dashboard. */
export const PLATFORM_PROJECT_SLUG = "relayit-hq";

/** `PLATFORM_EMAIL_FROM` is set but isn't an address, with or without a display name. */
export class PlatformEmailFromInvalid extends Data.TaggedError("PlatformEmailFromInvalid")<{
  readonly value: string;
}> {
  override readonly message =
    "PLATFORM_EMAIL_FROM must be an address, optionally with a name: Relayit <team@relayit.io>";
}

/**
 * `PLATFORM_EMAIL_FROM`: the address Relayit's own mail (invitations) is sent from, as
 * Relayit HQ. The worker adds its domain to HQ; the api sends from it. Unset or empty, as a
 * platform's form leaves it, there is no HQ and invitations are shared by hand.
 */
export const platformEmailFromConfig = Effect.gen(function* () {
  const value = yield* Config.String("PLATFORM_EMAIL_FROM").pipe(Config.withDefault(""));
  if (value.trim() === "") {
    return Option.none();
  }
  const from = tryParseEmailFrom(value);
  return from === undefined ? yield* new PlatformEmailFromInvalid({ value }) : Option.some(from);
});

export class PlatformProjectError extends Data.TaggedError("PlatformProjectError")<{
  readonly cause?: unknown;
  readonly message: string;
  readonly operation: "create" | "members";
  readonly slug?: string;
}> {}

/**
 * Makes sure Relayit HQ exists, every platform admin is one of its owners, and the Domain
 * Relayit's own mail is sent from (`fqdn`, the domain of `PLATFORM_EMAIL_FROM`) is added to
 * it, so all an operator does is publish the DNS records its Domains page shows. Safe to run
 * on every start, by several workers at once.
 *
 * Admins are added, never removed: one whose admin role is taken away stays an owner until
 * removed in the dashboard. The Domain is added as any Project adds one: SES identity, DKIM
 * key and verification, or, when another Project holds it, a claim proven by DNS.
 */
export const ensurePlatformProject = (input: { readonly fqdn: string }) =>
  Effect.gen(function* () {
    const db = yield* DB;

    const organizationId = yield* db
      .transaction((tx) =>
        Effect.gen(function* () {
          // Any conflict is let through: the partial index on `platform` (HQ made by another
          // worker), or the slug, held by a customer, which the read below then reports.
          yield* tx
            .insert(organization)
            .values({ name: "Relayit HQ", platform: true, slug: PLATFORM_PROJECT_SLUG })
            .onConflictDoNothing();
          // Locked, so two workers starting together add each admin once.
          const [hq] = yield* tx
            .select({ id: organization.id })
            .from(organization)
            .where(eq(organization.platform, true))
            .for("update");
          if (!hq) {
            return yield* new PlatformProjectError({
              message: "Relayit HQ could not be made: another Project holds its slug.",
              operation: "create",
              slug: PLATFORM_PROJECT_SLUG,
            });
          }

          // better-auth's admin plugin keeps roles comma-separated.
          const admins = yield* tx
            .select({ id: user.id })
            .from(user)
            .leftJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, hq.id)))
            .where(and(isNull(member.id), sql`'admin' = any(string_to_array(${user.role}, ','))`));
          if (admins.length > 0) {
            yield* tx.insert(member).values(
              admins.map((admin) => ({
                createdAt: new Date(),
                organizationId: hq.id,
                role: "owner",
                userId: admin.id,
              })),
            );
          }
          return hq.id;
        }),
      )
      .pipe(
        Effect.mapError((cause) => {
          switch (cause._tag) {
            case "PlatformProjectError":
              return cause;
            default:
              return new PlatformProjectError({
                cause,
                message: "Failed to make Relayit HQ or add the platform's admins to it.",
                operation: "members",
              });
          }
        }),
      );

    yield* createCustomDomain({ fqdn: input.fqdn, organizationId });
  });
