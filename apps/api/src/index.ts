import { logged } from "@repo/logging";
import { requireMigrated } from "@repo/persistence/db/migrate";
import { parseBetterAuthSecrets } from "@repo/persistence/crypto/auth-secrets";
import { Effect, Fiber, Layer, Option, Redacted } from "effect";
import { apiConfig } from "./env";
import { apiServer } from "./http";
import { makeApiServices } from "./layers";
import { ApiAuth } from "./lib/auth";

const apiProgram = Effect.gen(function* () {
  const config = yield* apiConfig;
  yield* requireMigrated({ databaseUrl: Redacted.value(config.databaseUrl) });

  const server = apiServer({
    appOrigin: config.appUrl.origin,
    dashboard: {
      billing: Option.isSome(config.stripe),
      emailWorkspaceEditing: config.emailWorkspaceEditing,
      githubSignIn: Option.isSome(config.github),
    },
    hostname: config.hostname,
    platformEmail: config.platformEmailFrom,
    port: config.port,
    // The worker signs with the current secret; a link signed before a rotation still verifies.
    unsubscribeSecrets: [
      ...parseBetterAuthSecrets(Redacted.value(config.betterAuthSecrets)).keys.values(),
    ],
  }).pipe(
    Layer.provide(
      ApiAuth.layer({
        ...config,
        // better-auth's rate limit is for deployments; development and tests sign in often.
        rateLimit: !Option.exists(config.nodeEnv, (env) => env === "development" || env === "test"),
      }),
    ),
    Layer.provide(makeApiServices(config)),
  );

  yield* Layer.build(server);
  yield* Effect.logInfo(`Relayit API listening on ${config.hostname}:${config.port}`);
  return yield* Effect.never;
}).pipe(Effect.scoped);

const fiber = Effect.runFork(apiProgram.pipe(logged("Process failed")));
let shuttingDown = false;

const shutdown = (signal: NodeJS.Signals) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  void Effect.runPromise(Fiber.interrupt(fiber)).finally(() => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.kill(process.pid, signal);
  });
};
const onSigint = () => shutdown("SIGINT");
const onSigterm = () => shutdown("SIGTERM");

process.once("SIGINT", onSigint);
process.once("SIGTERM", onSigterm);
