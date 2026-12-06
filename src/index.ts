/**
 * API process entrypoint.
 *
 * This file owns three things and nothing else:
 *
 *   1. Building the dependency graph explicitly and passing it down. No module
 *      below here reaches for `process.env` or constructs its own client.
 *   2. Crash recovery on boot: `reapOrphans()` reclaims sandboxes left behind
 *      by a previous process. Orphan containers after a crash are the expected
 *      first bug in this project, so the recovery path runs before the server
 *      accepts a single request.
 *   3. Shutdown. Signals, unhandled rejections and uncaught exceptions all end
 *      in the same place, and a hung connection cannot hold the process open.
 */

import "dotenv/config";

import { ConfigError, describeConfig, loadConfig, type Config } from "./config.js";
import { connectPrisma, disconnectPrisma, type PrismaClient } from "./db.js";
import { createLogger, registerSecret, type Logger } from "./logger.js";
import { createRedisConnections, type RedisConnections } from "./redis.js";
import { createRunCanceller, createRunsQueue } from "./queue/index.js";
import { createGitHubService } from "./github/index.js";
import { RedisLogBus, RedisStatusBus, createPrismaLogStore } from "./logbus/index.js";
import { createSandboxProvider } from "./sandbox/index.js";
// Importing the worker module is side-effect free: its composition root runs
// only when that file is the process entrypoint.
import { createIsRunActive } from "./worker/index.js";
import {
  createDevAuthenticator,
  createPrismaInstallationStore,
  createPrismaInstallationWebhookStore,
  createPrismaRunStore,
  createServer,
  type RunningServer,
} from "./server/index.js";

/** How long shutdown gets before the process is killed regardless. */
const SHUTDOWN_TIMEOUT_MS = 15_000;

interface Runtime {
  readonly logger: Logger;
  readonly prisma: PrismaClient;
  readonly redis: RedisConnections;
  readonly queue: ReturnType<typeof createRunsQueue>;
  readonly server: RunningServer;
}

async function main(): Promise<void> {
  // ---- configuration -----------------------------------------------------
  // Parsed first and on its own, so a bad environment never opens a socket.
  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  // Teach the logger the literal secrets before anything can log them.
  registerSecret(config.github.privateKey);
  registerSecret(config.github.webhookSecret);
  registerSecret(config.anthropic.apiKey);
  registerSecret(config.databaseUrl);

  const logger = createLogger({ level: config.logLevel, name: "api" });
  installProcessHandlers(logger);
  // describeConfig, never the config itself: it holds three secrets.
  logger.info({ config: describeConfig(config) }, "cloud-agent api starting");

  // ---- infrastructure ----------------------------------------------------
  const prisma = await connectPrisma({ verbose: config.nodeEnv === "development" });
  logger.debug("postgres connected");

  const redis = createRedisConnections(config.redisUrl);
  logger.debug("redis connections opened");

  // ---- the sandbox seam --------------------------------------------------
  // Per-run limits (cpus, memory, lifetimes) are applied when a SandboxSpec is
  // built in the worker; the provider only needs the image and a log sink.
  const sandboxProvider = createSandboxProvider(config.sandbox.provider, {
    defaultImage: config.sandbox.image,
    logger: (message: string) => {
      logger.debug({ source: "sandbox" }, message);
    },
    // Without this predicate the reaper treats every run as dead and removes
    // EVERY managed container on the host. Restarting the API while a worker
    // is mid-run would then kill that run's sandbox. Active runs are the ones
    // still moving through the pipeline.
    isRunActive: createIsRunActive(prisma),
  });

  // Crash recovery. Runs before the server listens: a previous process may
  // have died holding containers, and they bill CPU until something reaps them.
  try {
    const reaped = await sandboxProvider.reapOrphans();
    logger.info({ reaped, provider: sandboxProvider.name }, "reaped orphaned sandboxes on boot");
  } catch (error) {
    // A failed reap is loud but not fatal: the API still serves, and the next
    // boot (or the worker's own reap) tries again.
    logger.error({ err: error }, "orphan reap failed on boot; continuing");
  }

  // ---- domain services ---------------------------------------------------
  const logBus = new RedisLogBus({
    publisher: redis.publisher,
    subscriber: redis.subscriber,
    store: createPrismaLogStore(prisma),
    logger,
  });

  // Its own subscriber connection, not redis.subscriber: ioredis puts a
  // connection into subscriber mode exclusively, so the log bus and the status
  // bus cannot share one.
  const statusBus = new RedisStatusBus({
    publisher: redis.publisher,
    subscriber: redis.statusSubscriber,
    logger,
  });

  const queue = createRunsQueue(redis.queue);
  const canceller = createRunCanceller(queue, redis.publisher);

  // `github` is built here so the API process holds exactly one token cache.
  // The webhook route and the worker both go through it.
  const github = createGitHubService();
  void github;

  // AUTH IS A PLACEHOLDER. The design doc leaves "auth for the app's own users"
  // to the builder; until that exists, the only accepted bearer tokens are the
  // user ids listed in DEV_USER_IDS, and an empty list closes every route.
  const devUserIds = (process.env.DEV_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  const auth = createDevAuthenticator(devUserIds);

  // ---- the server --------------------------------------------------------
  const server = createServer({
    runs: createPrismaRunStore(prisma),
    installations: createPrismaInstallationStore(prisma),
    queue,
    canceller,
    logBus,
    statusBus,
    // Mounts POST /api/github/webhook, which docs/GITHUB_APP.md tells users to
    // point the App at. Unauthenticated by design: the HMAC is the credential.
    githubWebhooks: {
      secret: config.github.webhookSecret,
      installations: createPrismaInstallationWebhookStore(prisma, {
        // TODO(auth): the owner of a new installation is whoever installed it
        // on GitHub, which we cannot resolve until OAuth links accounts to
        // users. Until then a single-user dev deploy names its own id here,
        // and a multi-user one refreshes known installations only.
        ...(devUserIds.length === 1 ? { ownerUserId: devUserIds[0] } : {}),
      }),
    },
    auth,
    logger,
  });

  const boundPort = await server.listen(config.port);
  logger.info({ port: boundPort, nodeEnv: config.nodeEnv }, "listening");

  installSignalHandlers({ logger, prisma, redis, queue, server });
}

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

function installSignalHandlers(runtime: Runtime): void {
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      runtime.logger.warn({ signal }, "second signal during shutdown; exiting now");
      process.exit(1);
    }
    shuttingDown = true;
    runtime.logger.info({ signal }, "shutting down");

    // Nothing below may hold the process open indefinitely. A socket with an
    // open log stream would otherwise block close() forever.
    const forceExit = setTimeout(() => {
      runtime.logger.fatal({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, "shutdown timed out; forcing exit");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    void (async () => {
      let exitCode = 0;
      // Order matters: stop accepting work, then drain, then close the stores.
      const steps: ReadonlyArray<{ name: string; run: () => Promise<unknown> }> = [
        { name: "server", run: () => runtime.server.close() },
        { name: "queue", run: () => runtime.queue.close() },
        { name: "redis", run: () => runtime.redis.closeAll() },
        { name: "prisma", run: () => disconnectPrisma() },
      ];
      for (const step of steps) {
        try {
          await step.run();
          runtime.logger.debug({ step: step.name }, "closed");
        } catch (error) {
          exitCode = 1;
          runtime.logger.error({ err: error, step: step.name }, "failed to close cleanly");
        }
      }
      clearTimeout(forceExit);
      runtime.logger.info({ exitCode }, "shutdown complete");
      process.exit(exitCode);
    })();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function installProcessHandlers(logger: Logger): void {
  process.on("unhandledRejection", (reason: unknown) => {
    logger.fatal({ err: reason }, "unhandled promise rejection");
    process.exit(1);
  });
  process.on("uncaughtException", (error: Error) => {
    logger.fatal({ err: error }, "uncaught exception");
    process.exit(1);
  });
}

// ---------------------------------------------------------------------------

main().catch((error: unknown) => {
  // Boot failed before a logger existed, or while building dependencies.
  process.stderr.write(`cloud-agent failed to start: ${String(error)}\n`);
  if (error instanceof Error && error.stack !== undefined) {
    process.stderr.write(`${error.stack}\n`);
  }
  process.exit(1);
});
