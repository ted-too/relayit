import { billingUserOf } from "@repo/channels/billing-user";
import { removeDeletedProjectDomains } from "@repo/channels/email/custom-domain";
import { allocateSandboxDomain } from "@repo/channels/email/sandbox";
import type { Jobs } from "@repo/jobs";
import { failureAnnotations } from "@repo/logging";
import { syncSessionUserLimits } from "@repo/persistence/auth/plans";
import {
  APIError,
  type Auth,
  type AuthConfig,
  createAuth,
  createAuthMiddleware,
  getSessionFromCtx,
} from "@repo/persistence/auth/server";
import { DB } from "@repo/persistence/db/effect";
import { createPromiseDb, type PromiseDb } from "@repo/persistence/db/promise";
import { organization, user } from "@repo/persistence/db/schema";
import { makeRedisClient } from "@repo/redis";
import { and, eq, isNull } from "drizzle-orm";
import { Context, Effect, Layer, Option, Redacted } from "effect";
import Stripe from "stripe";
import type { ApiConfig } from "../env";

const BILLING_USER_LEAVING =
  "Reassign the Billing User before leaving or removing this member from the Project";

const PLATFORM_PROJECT_DELETE = "Relayit HQ sends the platform's own mail and can't be deleted";

/**
 * better-auth, which serves `/auth/*`, resolves dashboard sessions and verifies API
 * keys, and the promise database its hooks and the key lookups use. Both are closed when
 * the layer is released.
 */
export class ApiAuth extends Context.Service<
  ApiAuth,
  { readonly auth: Auth; readonly db: PromiseDb }
>()("api/ApiAuth") {
  static readonly layer = (
    config: Pick<
      ApiConfig,
      | "apiUrl"
      | "appUrl"
      | "authCookieDomain"
      | "clientIpHeader"
      | "databaseUrl"
      | "github"
      | "redisKeyPrefix"
      | "redisUrl"
      | "stripe"
    > & { readonly rateLimit: boolean },
  ) =>
    Layer.effect(
      ApiAuth,
      Effect.gen(function* () {
        // The pool and the Redis client report connection trouble from callbacks, and
        // better-auth's hooks are promises; run those effects with the app's services.
        const services = yield* Effect.context<DB | Jobs>();
        const effectDb = yield* DB;
        const runFork = (effect: Effect.Effect<void>) => Effect.runForkWith(services)(effect);
        const runPromise = <A, E>(effect: Effect.Effect<A, E, DB | Jobs>) =>
          Effect.runPromiseWith(services)(effect);
        const db = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createPromiseDb({
              databaseUrl: Redacted.value(config.databaseUrl),
              onPoolError: (error) =>
                runFork(
                  Effect.logWarning("Database connection dropped; pool will reconnect", error).pipe(
                    Effect.annotateLogs({ connection: "auth" }),
                  ),
                ),
            }),
          ),
          (db) => Effect.promise(() => db.$client.end()),
        );
        const redis = yield* Effect.acquireRelease(
          Effect.sync(() =>
            makeRedisClient({
              onReconnect: (event) =>
                runFork(
                  Effect.logWarning(
                    "Redis connection lost; replaced client and retried",
                    event.cause,
                  ).pipe(
                    Effect.annotateLogs({
                      code: event.code,
                      command: event.command,
                      connection: "auth",
                    }),
                  ),
                ),
              url: Redacted.value(config.redisUrl),
            }),
          ),
          (redis) => Effect.sync(() => redis.close()),
        );

        const stripe = Option.getOrUndefined(
          Option.map(
            config.stripe,
            (stripe) =>
              ({
                client: new Stripe(Redacted.value(stripe.secretKey), {
                  apiVersion: "2026-08-26.dahlia",
                }),
                plans: {
                  broadcast: {
                    annualPriceId: stripe.priceBroadcastAnnual,
                    monthlyPriceId: stripe.priceBroadcastMonthly,
                  },
                  signal: {
                    annualPriceId: stripe.priceSignalAnnual,
                    monthlyPriceId: stripe.priceSignalMonthly,
                  },
                },
                webhookSecret: Redacted.value(stripe.webhookSecret),
              }) satisfies NonNullable<AuthConfig["plugins"]>["stripe"],
          ),
        );

        // A Project without a Sandbox Domain gets one when one is allocatable; if none is,
        // it waits for the next sign-in.
        const allocateSandbox = (organizationId: string) =>
          runPromise(
            allocateSandboxDomain(organizationId).pipe(
              Effect.annotateLogs({ organizationId }),
              Effect.tapError((error) =>
                Effect.logWarning("Sandbox Domain allocation skipped").pipe(
                  Effect.annotateLogs(failureAnnotations(error)),
                ),
              ),
              Effect.catchTags({ SandboxAllocateError: () => Effect.succeed(null) }),
            ),
          );

        // better-auth's hooks around a Project's deletion share nothing but the Project.
        const domainLinksOfDeleting = new Map<
          string,
          Parameters<typeof removeDeletedProjectDomains>[0]["links"]
        >();

        const auth = createAuth({
          baseUrl: config.apiUrl.origin,
          clientIpHeader: Option.getOrUndefined(config.clientIpHeader),
          cookieDomain: Option.getOrUndefined(config.authCookieDomain),
          db,
          errorUrl: new URL("/auth/sign-in", config.appUrl.origin).href,
          rateLimit: config.rateLimit,
          hooks: {
            // leaveOrganization does not invoke organizationHooks.beforeRemoveMember in
            // this better-auth version: guard the leave path explicitly.
            before: createAuthMiddleware(async (ctx) => {
              if (ctx.path !== "/organization/leave") {
                return;
              }
              const organizationId = (ctx.body as { organizationId?: string } | undefined)
                ?.organizationId;
              if (!organizationId) {
                return;
              }
              const session = await getSessionFromCtx(ctx);
              const userId = session?.user?.id;
              if (
                userId &&
                (await runPromise(billingUserOf(effectDb, organizationId))) === userId
              ) {
                throw new APIError("BAD_REQUEST", { message: BILLING_USER_LEAVING });
              }
            }),
            after: createAuthMiddleware(async (ctx) => {
              const userId = ctx.context.newSession?.user?.id;
              if (!userId) {
                return;
              }

              await syncSessionUserLimits(db, { stripeConfigured: Boolean(stripe), userId });

              if (stripe) {
                const row = await db.query.user.findFirst({
                  columns: { email: true, id: true, name: true, stripeCustomerId: true },
                  where: { id: userId },
                });
                if (row && !row.stripeCustomerId) {
                  const existing = await stripe.client.customers.list({
                    email: row.email,
                    limit: 1,
                  });
                  const customer =
                    existing.data[0] ??
                    (await stripe.client.customers.create({
                      email: row.email,
                      metadata: { userId: row.id },
                      name: row.name,
                    }));
                  await db
                    .update(user)
                    .set({ stripeCustomerId: customer.id })
                    .where(and(eq(user.id, row.id), isNull(user.stripeCustomerId)));
                }
              }

              const withoutSandbox = await db.query.organization.findMany({
                columns: { id: true },
                where: { members: { userId }, sandboxDomainId: { isNull: true } },
              });
              for (const { id } of withoutSandbox) {
                await allocateSandbox(id);
              }
            }),
          },
          plugins: {
            organization: {
              hooks: {
                afterCreateOrganization: async ({ organization: created, user: createdBy }) => {
                  await db
                    .update(organization)
                    .set({ billingUserId: createdBy.id })
                    .where(eq(organization.id, created.id));
                  await allocateSandbox(created.id);
                },
                // A Project's links to its Domains go with it in the database, where no
                // code sees them: they are read while they exist and followed up once the
                // Project has gone. A failure doesn't undo the deletion; the worker removes
                // the Domains left without a link when it next starts.
                beforeDeleteOrganization: async ({ organization: deleting }) => {
                  // The worker would only make it again, without its sending Domain's history.
                  const project = await db.query.organization.findFirst({
                    columns: { platform: true },
                    where: { id: deleting.id },
                  });
                  if (project?.platform) {
                    throw new APIError("BAD_REQUEST", { message: PLATFORM_PROJECT_DELETE });
                  }
                  domainLinksOfDeleting.set(
                    deleting.id,
                    await db.query.organizationDomain.findMany({
                      columns: { customDomainId: true, ownershipVerificationStatus: true },
                      where: { organizationId: deleting.id },
                    }),
                  );
                },
                afterDeleteOrganization: async ({ organization: deleted }) => {
                  const links = domainLinksOfDeleting.get(deleted.id) ?? [];
                  domainLinksOfDeleting.delete(deleted.id);
                  await runPromise(
                    removeDeletedProjectDomains({ links, organizationId: deleted.id }).pipe(
                      Effect.annotateLogs({ organizationId: deleted.id }),
                      Effect.tapError((error) =>
                        Effect.logWarning("Domains of a deleted Project not removed").pipe(
                          Effect.annotateLogs(failureAnnotations(error)),
                        ),
                      ),
                      Effect.catchTags({ CustomDomainError: () => Effect.void }),
                    ),
                  );
                },
                beforeRemoveMember: async ({ member: removed, organization: from }) => {
                  if ((await runPromise(billingUserOf(effectDb, from.id))) === removed.userId) {
                    throw new APIError("BAD_REQUEST", { message: BILLING_USER_LEAVING });
                  }
                },
              },
            },
            stripe,
          },
          redis,
          redisKeyPrefix: config.redisKeyPrefix,
          trustedOrigins: [config.appUrl.origin],
          socialProviders: Option.getOrUndefined(
            Option.map(config.github, (github) => ({
              github: {
                clientId: github.clientId,
                clientSecret: Redacted.value(github.clientSecret),
              },
            })),
          ),
        });
        return { auth, db };
      }),
    );
}
