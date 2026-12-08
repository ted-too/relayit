import { logLevelConfig } from "@repo/logging";
import { objectStorageConfig } from "@repo/object-storage";
import { emailBackendConfig, selectEmailBackend } from "@repo/provider-aws/email/backend";
import { Config, Data, Effect, Option, Redacted } from "effect";
import { tryParseEmailFrom } from "./routes/messages/validators/email";

/** `PLATFORM_EMAIL_FROM` is set but isn't an address, with or without a display name. */
class PlatformEmailFromInvalid extends Data.TaggedError("PlatformEmailFromInvalid")<{
  readonly value: string;
}> {
  override readonly message =
    "PLATFORM_EMAIL_FROM must be an address, optionally with a name: Relayit <team@relayit.io>";
}

const filled = (group: Record<string, string | Redacted.Redacted<string>>) =>
  Object.values(group).every(
    (value) => (Redacted.isRedacted(value) ? Redacted.value(value) : value) !== "",
  );

/** All six, or billing is off and every Plan limit unlimited. */
const stripeConfig = Config.all({
  priceBroadcastAnnual: Config.String("STRIPE_PRICE_BROADCAST_ANNUAL"),
  priceBroadcastMonthly: Config.String("STRIPE_PRICE_BROADCAST_MONTHLY"),
  priceSignalAnnual: Config.String("STRIPE_PRICE_SIGNAL_ANNUAL"),
  priceSignalMonthly: Config.String("STRIPE_PRICE_SIGNAL_MONTHLY"),
  secretKey: Config.Redacted("STRIPE_SECRET_KEY"),
  webhookSecret: Config.Redacted("STRIPE_WEBHOOK_SECRET"),
}).pipe(Config.option);

export const apiConfig = Effect.gen(function* () {
  const config = yield* Config.all({
    // This api's public origin: better-auth's base URL, so the GitHub OAuth callback and
    // Stripe's webhook are on it.
    apiUrl: Config.URL("API_URL"),
    // The dashboard's origin: the one origin CORS grants and better-auth trusts, where
    // sign-in returns to, and the only origin the dashboard's operations accept a change
    // from.
    appUrl: Config.URL("APP_URL"),
    // Parent domain for the session cookie (e.g. `relayit.io`) so the marketing site can
    // tell a visitor is signed in. Unset, the cookie is host-only, on the api's host.
    authCookieDomain: Config.String("AUTH_COOKIE_DOMAIN").pipe(Config.option),
    betterAuthSecrets: Config.Redacted("BETTER_AUTH_SECRETS"),
    // The header the proxy in front of the api puts the client's IP in, for better-auth's
    // per-client rate limits. Only a header the proxy overwrites is safe to name.
    clientIpHeader: Config.String("CLIENT_IP_HEADER").pipe(Config.option),
    databaseUrl: Config.Redacted("DATABASE_URL"),
    emailBackend: Config.Literals(["ses", "fake"], "EMAIL_BACKEND").pipe(Config.option),
    // Workspace source runs with this deployment's environment when it is built and
    // rendered (#143, #163), so only `enabled` lets it be written, built, previewed,
    // published or newly linked. Unset or anything else, Email Workspaces are frozen.
    emailWorkspaceEditing: Config.String("EMAIL_WORKSPACE_EDITING").pipe(Config.withDefault("")),
    github: Config.all({
      clientId: Config.String("GITHUB_CLIENT_ID"),
      clientSecret: Config.Redacted("GITHUB_CLIENT_SECRET"),
    }).pipe(Config.option),
    hostname: Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
    logLevel: logLevelConfig,
    nodeEnv: Config.String("NODE_ENV").pipe(Config.option),
    port: Config.Port("PORT").pipe(Config.withDefault(3005)),
    redisKeyPrefix: Config.String("REDIS_KEY_PREFIX").pipe(Config.withDefault("")),
    redisUrl: Config.Redacted("REDIS_URL"),
    // The deployment's SES account, where Domains are registered; only EMAIL_BACKEND=ses
    // needs them.
    sesAccessKeyId: Config.String("SES_ACCESS_KEY_ID").pipe(Config.option),
    sesRegions: Config.String("SES_REGIONS").pipe(Config.option),
    sesSecretAccessKey: Config.Redacted("SES_SECRET_ACCESS_KEY").pipe(Config.option),
    stripe: stripeConfig,
    // Relayit's own mail (invitations so far), sent like any other through accept, as the
    // Project with this slug, from this address on one of its verified Domains. Without
    // both, invitations are made and their links shared by hand.
    platformEmail: Config.all({
      from: Config.String("PLATFORM_EMAIL_FROM"),
      projectSlug: Config.String("PLATFORM_EMAIL_PROJECT"),
    }).pipe(Config.option),
    // Email Workspaces' Git and builds. Without both, the Template catalog works and the
    // workspace operations answer 503.
    templatingBuilder: Config.all({
      secret: Config.Redacted("TEMPLATING_BUILDER_SECRET"),
      url: Config.String("TEMPLATING_BUILDER_URL"),
    }).pipe(Config.option),
  });
  return {
    ...config,
    // An optional group set to empty strings, as a platform's form leaves it, is unset.
    authCookieDomain: Option.filter(config.authCookieDomain, (domain) => domain !== ""),
    clientIpHeader: Option.filter(config.clientIpHeader, (header) => header !== ""),
    emailWorkspaceEditing: config.emailWorkspaceEditing === "enabled",
    github: Option.filter(config.github, (github) => filled(github)),
    stripe: Option.filter(config.stripe, (stripe) => filled(stripe)),
    templatingBuilder: Option.filter(config.templatingBuilder, (builder) => filled(builder)),
    platformEmail: yield* Option.match(
      Option.filter(config.platformEmail, (platformEmail) => filled(platformEmail)),
      {
        onNone: () => Effect.succeedNone,
        onSome: ({ from, projectSlug }) => {
          const parsed = tryParseEmailFrom(from);
          return parsed === undefined
            ? Effect.fail(new PlatformEmailFromInvalid({ value: from }))
            : Effect.succeedSome({ from: parsed, projectSlug });
        },
      },
    ),
    emailBackend: yield* emailBackendConfig({
      accessKeyId: Option.getOrUndefined(config.sesAccessKeyId),
      kind: yield* selectEmailBackend({
        configured: Option.getOrUndefined(config.emailBackend),
        nodeEnv: Option.getOrUndefined(config.nodeEnv),
      }),
      regions: Option.getOrUndefined(config.sesRegions),
      secretAccessKey: Option.getOrUndefined(
        config.sesSecretAccessKey.pipe(Option.map(Redacted.value)),
      ),
    }),
    objectStorage: yield* objectStorageConfig,
  };
});

export type ApiConfig = Effect.Success<typeof apiConfig>;
