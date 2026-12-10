import { DB } from "@repo/persistence/db/effect";
import { type ChannelType, type MessagePurpose, organization } from "@repo/persistence/db/schema";
import { eq } from "drizzle-orm";
import { Context, Data, Effect, Layer, Schema } from "effect";
import { billingUserIdOf } from "./billing-user";

export interface UsagePolicyInput {
  readonly billingUserId?: string;
  readonly channel: ChannelType;
  readonly organizationId: string;
  readonly purpose: MessagePurpose;
  readonly reservedAt: string;
}

export interface UsagePolicyResult {
  readonly billingUserId: string;
  readonly dailyLimit: number | null;
  readonly monthlyLimit: number | null;
  readonly periodEnd: Date;
  readonly periodStart: Date;
}

export class UsagePolicyError extends Data.TaggedError("UsagePolicyError")<{
  readonly cause?: unknown;
  readonly code:
    | "billing_user_not_found"
    | "channel_limits_invalid"
    | "channel_limits_not_found"
    | "user_not_found";
  readonly organizationId: string;
}> {}

export interface UsagePolicyService {
  readonly resolve: (input: UsagePolicyInput) => Effect.Effect<UsagePolicyResult, UsagePolicyError>;
}

export class UsagePolicy extends Context.Service<UsagePolicy, UsagePolicyService>()(
  "Channels/UsagePolicy",
) {}

// The ledger reads a negative limit as unlimited, so a cap is null or a count, nothing else.
const SendCap = Schema.NullOr(
  Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
);

/**
 * `user_channel.limits`, then one purpose's caps in it. Both caps are required: a row in
 * any other shape (the `managed` level #34 dropped, a hand-edited one) fails the send
 * instead of being read as having no caps.
 */
const decodeLimits = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));
const decodePurposeCaps = Schema.decodeUnknownEffect(
  Schema.Struct({ dailySends: SendCap, monthlySends: SendCap }),
);

const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));

const anniversaryDate = (year: number, month: number, anchor: Date) =>
  new Date(
    Date.UTC(
      year,
      month,
      Math.min(anchor.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate()),
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );

const anniversaryPeriod = (anchor: Date, at: Date) => {
  let start = anniversaryDate(at.getUTCFullYear(), at.getUTCMonth(), anchor);
  if (at < start) {
    const month = at.getUTCMonth() === 0 ? 11 : at.getUTCMonth() - 1;
    const year = at.getUTCMonth() === 0 ? at.getUTCFullYear() - 1 : at.getUTCFullYear();
    start = anniversaryDate(year, month, anchor);
  }
  const month = start.getUTCMonth() === 11 ? 0 : start.getUTCMonth() + 1;
  const year = start.getUTCMonth() === 11 ? start.getUTCFullYear() + 1 : start.getUTCFullYear();
  return { end: anniversaryDate(year, month, anchor), start };
};

export const UsagePolicyLive = Layer.effect(
  UsagePolicy,
  Effect.gen(function* () {
    const db = yield* DB;

    return {
      resolve: (input) =>
        Effect.gen(function* () {
          const [project] = yield* db
            .select({ billingUserId: billingUserIdOf, platform: organization.platform })
            .from(organization)
            .where(eq(organization.id, input.organizationId))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new UsagePolicyError({
                    cause,
                    code: "billing_user_not_found",
                    organizationId: input.organizationId,
                  }),
              ),
            );

          // Relayit HQ sends the platform's own mail, which no customer's Plan pays for. Its
          // counters are its own, under its id, so none of it shows in a Billing User's Usage.
          if (project?.platform) {
            const now = new Date(input.reservedAt);
            return {
              billingUserId: input.organizationId,
              dailyLimit: null,
              monthlyLimit: null,
              periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
              periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
            } satisfies UsagePolicyResult;
          }

          const billingUserId = input.billingUserId ?? project?.billingUserId;

          if (!billingUserId) {
            return yield* new UsagePolicyError({
              code: "billing_user_not_found",
              organizationId: input.organizationId,
            });
          }

          const resolved = yield* Effect.all({
            channel: db.query.userChannel.findFirst({
              where: { channelType: input.channel, userId: billingUserId },
            }),
            subscriptions: db.query.subscription.findMany({
              where: { referenceId: billingUserId },
            }),
            user: db.query.user.findFirst({
              columns: { createdAt: true },
              where: { id: billingUserId },
            }),
          }).pipe(
            Effect.mapError(
              (cause) =>
                new UsagePolicyError({
                  cause,
                  code: "channel_limits_not_found",
                  organizationId: input.organizationId,
                }),
            ),
          );
          const { channel, subscriptions, user } = resolved;

          if (!channel) {
            return yield* new UsagePolicyError({
              code: "channel_limits_not_found",
              organizationId: input.organizationId,
            });
          }
          if (!user) {
            return yield* new UsagePolicyError({
              code: "user_not_found",
              organizationId: input.organizationId,
            });
          }

          const reservedAt = new Date(input.reservedAt);
          const subscription = subscriptions.find((candidate) => {
            if (
              (candidate.status !== "active" && candidate.status !== "trialing") ||
              !candidate.periodStart ||
              !candidate.periodEnd
            ) {
              return false;
            }
            return (
              asDate(candidate.periodStart) <= reservedAt &&
              asDate(candidate.periodEnd) > reservedAt
            );
          });
          const period =
            subscription?.periodStart && subscription.periodEnd
              ? {
                  end: asDate(subscription.periodEnd),
                  start: asDate(subscription.periodStart),
                }
              : anniversaryPeriod(asDate(user.createdAt), reservedAt);
          const bucket = yield* decodeLimits(channel.limits).pipe(
            Effect.flatMap((limits) => decodePurposeCaps(limits[input.purpose])),
            Effect.mapError(
              (cause) =>
                new UsagePolicyError({
                  cause,
                  code: "channel_limits_invalid",
                  organizationId: input.organizationId,
                }),
            ),
          );

          return {
            billingUserId,
            dailyLimit: bucket.dailySends,
            monthlyLimit: bucket.monthlySends,
            periodEnd: period.end,
            periodStart: period.start,
          } satisfies UsagePolicyResult;
        }),
    } satisfies UsagePolicyService;
  }),
);
