/**
 * Worker process entrypoint and composition root.
 *
 * This file owns three things and nothing else:
 *
 *   1. Building the dependency graph explicitly and passing it down. Every
 *      dependency is a static import, so a rename in a sibling module is a
 *      compile error here rather than a crash on the first `npm run worker`.
 *      (It used to resolve these by name through dynamic imports. That turned
 *      every rename into a runtime failure, and two of the guessed names were
 *      already wrong.)
 *   2. Crash recovery on boot: `reapOrphans()` reclaims sandboxes left behind
 *      by a previous process, before a single job is taken.
 *   3. Shutdown. The in-flight job gets a bounded grace period, then the
 *      worker is closed forcibly; a hung run cannot hold the process open.
 *
 * Nothing is constructed at module scope: importing this file starts no Redis
 * connection, opens no Docker socket and reads no credentials.
 *
 * The queue contract lives in src/queue, so the API and the worker agree on
 * the job shape without either owning the other.
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Worker, type ConnectionOptions, type Job } from "bullmq";
// Imported, not invoked, at module scope: `dotenv/config` would read .env on
// import, and the tests import this file for its wiring.
import { config as loadDotenv } from "dotenv";

import {
  ConfigError,
  describeConfig,
  loadConfig,
  type Config,
} from "../config.js";
import { connectPrisma, disconnectPrisma } from "../db.js";
import { createGitHubService } from "../github/index.js";
import {
  RedisLogBus,
  RedisStatusBus,
  createPrismaLogStore,
  type BusLogger,
  type PrismaLogLineClient,
  type RedisPublisher,
  type RedisSubscriber,
} from "../logbus/index.js";
import { createLogger, registerSecret, type Logger } from "../logger.js";
import {
  RUNS_QUEUE_NAME,
  type RunJobData,
  type RunJobResult,
} from "../queue/index.js";
import {
  closeRedis,
  createPubSubConnection,
  createQueueConnection,
  type Redis,
} from "../redis.js";
import { createSandboxProvider } from "../sandbox/index.js";
import type { GitHubService, RunStatus, SandboxProvider } from "../types.js";
import {
  DEFAULT_LIMITS,
  defaultPipelineConfig,
  runPipeline,
  type PipelineConfig,
  type PipelineDeps,
  type RunPatch,
  type RunStore,
} from "./pipeline.js";

export * from "./pipeline.js";

/** How long the in-flight job gets to finish after a signal arrives. */
const JOB_DRAIN_TIMEOUT_MS = 30_000;

/**
 * Total shutdown budget. Strictly larger than the drain budget: the drain is
 * one step of shutdown, and the steps after it (sandbox teardown, Redis,
 * Postgres) still need room before the process is killed regardless.
 */
const SHUTDOWN_TIMEOUT_MS = 45_000;

/**
 * Statuses a run can still be moving through. Anything else is finished, and
 * a sandbox still labelled with it is garbage.
 */
const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "queued",
  "starting",
  "cloning",
  "running",
  "pushing",
]);

export interface RunWorkerOptions {
  readonly connection: ConnectionOptions;
  readonly queueName?: string;
  readonly concurrency?: number;
}

/**
 * One job is one run.
 *
 * The processor resolves rather than throws when a run ends `failed`: the
 * failure is already on the Run row and has been streamed to the browser,
 * and a BullMQ retry would clone the repository again and race the branch
 * the first attempt already pushed. Retries exist for infrastructure
 * flakes, which surface as throws from the provider before a run starts.
 */
export function createRunWorker(
  deps: PipelineDeps,
  options: RunWorkerOptions,
): Worker<RunJobData, RunJobResult> {
  return new Worker<RunJobData, RunJobResult>(
    options.queueName ?? RUNS_QUEUE_NAME,
    async (job: Job<RunJobData>): Promise<RunJobResult> => {
      const outcome = await runPipeline(deps, {
        id: job.data.runId,
        request: job.data.request,
      });
      return {
        pullRequestUrl: outcome.pullRequestUrl,
        changed: outcome.changed,
      };
    },
    {
      connection: options.connection,
      concurrency: options.concurrency ?? 2,
    },
  );
}

// ---------------------------------------------------------------------------
// Configuration -> pipeline configuration
// ---------------------------------------------------------------------------

/**
 * Turn the validated process config into the per-run pipeline config.
 *
 * This is where SANDBOX_CPUS, SANDBOX_MEMORY_MB, SANDBOX_MAX_LIFETIME_SEC and
 * SANDBOX_IDLE_TIMEOUT_SEC stop being parsed values and start being limits on
 * a container: the pipeline passes `config.limits` straight into
 * `SandboxProvider.create()`. Without this mapping the process would validate
 * those variables carefully and then silently ignore every one of them.
 *
 * `diskMb` has no environment variable, so it keeps the pipeline default.
 */
export function pipelineConfigFrom(
  config: Config,
  overrides: Partial<PipelineConfig> = {},
): PipelineConfig {
  return defaultPipelineConfig({
    image: config.sandbox.image,
    limits: {
      ...DEFAULT_LIMITS,
      cpus: config.sandbox.cpus,
      memoryMb: config.sandbox.memoryMb,
      maxLifetimeSec: config.sandbox.maxLifetimeSec,
      idleTimeoutSec: config.sandbox.idleTimeoutSec,
    },
    // The agent needs exactly one secret inside the sandbox. Nothing else
    // from the worker's environment crosses the boundary.
    env: { ANTHROPIC_API_KEY: config.anthropic.apiKey },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// The run store the pipeline writes through
// ---------------------------------------------------------------------------

/**
 * Loosely typed on purpose: `@prisma/client` is generated at deploy time, so
 * this file cannot depend on the generated delegates. A real PrismaClient
 * satisfies this structurally.
 */
export interface PrismaPipelineClient {
  run: {
    findUnique(args: unknown): Promise<unknown>;
    findMany(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
  };
  sandbox: {
    upsert(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<unknown>;
  };
}

export interface PrismaPipelineStoreOptions {
  /** Stamped on the Sandbox row so the reaper knows who made it. */
  readonly provider: string;
  readonly image: string;
}

/**
 * The Run row is the authority on a run. Both buses are notifications; this
 * is the durable record, so every patch the pipeline produces lands here.
 *
 * `sandboxId` is not a column: it is the `Sandbox` row hanging off the run,
 * which is what orphan reaping reads. One sandbox per run (`runId` is unique),
 * so an upsert is the whole of it.
 */
export function createPrismaPipelineStore(
  prisma: PrismaPipelineClient,
  options: PrismaPipelineStoreOptions,
): RunStore {
  return {
    async updateRun(runId: string, patch: RunPatch): Promise<void> {
      const data: Record<string, unknown> = {};
      if (patch.status !== undefined) data["status"] = patch.status;
      if (patch.headBranch !== undefined) data["headBranch"] = patch.headBranch;
      if (patch.pullRequestUrl !== undefined) {
        data["pullRequestUrl"] = patch.pullRequestUrl;
      }
      if (patch.error !== undefined) data["error"] = patch.error;
      if (patch.startedAt !== undefined) data["startedAt"] = patch.startedAt;
      if (patch.finishedAt !== undefined) data["finishedAt"] = patch.finishedAt;
      if (patch.inputTokens !== undefined) data["inputTokens"] = patch.inputTokens;
      if (patch.outputTokens !== undefined) {
        data["outputTokens"] = patch.outputTokens;
      }

      if (Object.keys(data).length > 0) {
        await prisma.run.update({ where: { id: runId }, data });
      }

      // A null sandboxId means "no sandbox yet", not "delete the row": the
      // Sandbox row is how the reaper finds a container after a crash.
      if (patch.sandboxId !== undefined && patch.sandboxId !== null) {
        await prisma.sandbox.upsert({
          where: { runId },
          create: {
            runId,
            provider: options.provider,
            externalId: patch.sandboxId,
            image: options.image,
          },
          update: { externalId: patch.sandboxId, disposedAt: null },
        });
      }
    },

    async isCancelled(runId: string): Promise<boolean> {
      const row = (await prisma.run.findUnique({
        where: { id: runId },
        select: { status: true },
      })) as { status: RunStatus } | null;
      // A run whose row has vanished is not a run worth finishing.
      if (row === null) return true;
      return row.status === "cancelled";
    },

    async recordSandboxDisposed(runId: string, sandboxId: string): Promise<void> {
      await prisma.sandbox.updateMany({
        where: { runId, externalId: sandboxId },
        data: { disposedAt: new Date() },
      });
    },
  };
}

/**
 * Is this run still live? Asked once per run id found on the Docker host.
 *
 * Supplying it is what makes the boot sweep safe when a second process shares
 * the daemon: without it `reapOrphans()` treats every run as dead and kills
 * containers another worker is mid-run on.
 */
export function createIsRunActive(
  prisma: PrismaPipelineClient,
): (runId: string) => Promise<boolean> {
  return async (runId: string): Promise<boolean> => {
    const row = (await prisma.run.findUnique({
      where: { id: runId },
      select: { status: true },
    })) as { status: RunStatus } | null;
    if (row === null) return false;
    return ACTIVE_STATUSES.has(row.status);
  };
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

const NEVER_SUBSCRIBES =
  "the worker's buses are publish-only; it opens no subscriber connection";

/**
 * A subscriber that cannot subscribe.
 *
 * `RedisLogBus` and `RedisStatusBus` both take a subscriber because the API
 * process fans their events out to browsers. The worker only ever publishes:
 * it writes log lines and status transitions, and reads neither back. ioredis
 * puts a connection into subscriber mode *exclusively*, so a real subscriber
 * here would be a socket that can do nothing but sit idle.
 *
 * `on()` is a no-op because both constructors install a `message` listener
 * unconditionally. `subscribe()` rejects rather than resolving quietly, so
 * that if someone later makes the worker read from a bus, the mistake is a
 * logged error naming this comment instead of a stream that never delivers.
 * Both buses already catch a rejected subscribe and log it.
 */
export function publishOnlySubscriber(): RedisSubscriber {
  return {
    subscribe(): Promise<never> {
      return Promise.reject(new Error(NEVER_SUBSCRIBES));
    },
    unsubscribe(): Promise<never> {
      return Promise.reject(new Error(NEVER_SUBSCRIBES));
    },
    on(): unknown {
      return undefined;
    },
  };
}

export interface WorkerDepsInput {
  readonly config: Config;
  readonly prisma: PrismaPipelineClient & PrismaLogLineClient;
  /** One ordinary-command connection. Both buses publish through it. */
  readonly publisher: RedisPublisher;
  readonly sandboxes: SandboxProvider;
  readonly github: GitHubService;
  readonly logger?: BusLogger | undefined;
  readonly pipelineConfig?: Partial<PipelineConfig>;
}

/**
 * The whole dependency graph the pipeline runs on, assembled from
 * already-constructed infrastructure.
 *
 * Split out from `main()` so the wiring can be exercised without a Redis
 * server, a Docker daemon or a database: everything below takes its
 * collaborators as arguments.
 */
export function createWorkerDeps(input: WorkerDepsInput): PipelineDeps {
  const subscriber = publishOnlySubscriber();

  const logs = new RedisLogBus({
    publisher: input.publisher,
    subscriber,
    store: createPrismaLogStore(input.prisma),
    ...(input.logger === undefined ? {} : { logger: input.logger }),
  });

  // Wired here for a reason: the pipeline publishes a transition on every
  // phase change, but only if it is given a status bus. Without this the
  // browser learns a run moved on its next poll and the live view is dead.
  const statusBus = new RedisStatusBus({
    publisher: input.publisher,
    subscriber,
    ...(input.logger === undefined ? {} : { logger: input.logger }),
  });

  return {
    sandboxes: input.sandboxes,
    github: input.github,
    logs,
    statusBus,
    store: createPrismaPipelineStore(input.prisma, {
      provider: input.sandboxes.name,
      image: input.config.sandbox.image,
    }),
    config: pipelineConfigFrom(input.config, input.pipelineConfig ?? {}),
  };
}

// ---------------------------------------------------------------------------
// Composition root
// ---------------------------------------------------------------------------

interface WorkerRuntime {
  readonly logger: Logger;
  readonly worker: Worker<RunJobData, RunJobResult>;
  readonly sandboxes: SandboxProvider;
  readonly connections: readonly Redis[];
}

async function main(): Promise<void> {
  loadDotenv();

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

  const logger = createLogger({ level: config.logLevel, name: "worker" });
  installProcessHandlers(logger);
  // describeConfig, never the config itself: it holds three secrets.
  logger.info({ config: describeConfig(config) }, "cloud-agent worker starting");

  // ---- infrastructure ----------------------------------------------------
  const prisma = await connectPrisma({ verbose: config.nodeEnv === "development" });
  logger.debug("postgres connected");

  /**
   * Two Redis connections, not the API's four.
   *
   *   - `queue`     BullMQ, which blocks on BRPOPLPUSH and therefore needs
   *                 `maxRetriesPerRequest: null`.
   *   - `publisher` Ordinary commands. The log bus and the status bus both
   *                 publish through it; publishing is not exclusive.
   *
   * No subscriber connection: the worker publishes to both buses and reads
   * from neither, and cancellation is observed by polling the Run row at each
   * checkpoint rather than over pub/sub. See `publishOnlySubscriber()`.
   */
  const queueConnection = createQueueConnection(config.redisUrl);
  const publisher = createPubSubConnection(config.redisUrl);
  logger.debug("redis connections opened");

  // ---- the sandbox seam --------------------------------------------------
  // Per-run limits (cpus, memory, lifetimes) travel in the PipelineConfig and
  // are applied when the spec is built; the provider needs the image, a log
  // sink, and a way to tell a live run from a dead one.
  const sandboxes = createSandboxProvider(config.sandbox.provider, {
    defaultImage: config.sandbox.image,
    isRunActive: createIsRunActive(prisma),
    logger: (message: string) => {
      logger.debug({ source: "sandbox" }, message);
    },
  });

  // Crash recovery. Runs before the first job is taken: a previous process may
  // have died holding containers, and they bill CPU until something reaps them.
  try {
    const reaped = await sandboxes.reapOrphans();
    logger.info({ reaped, provider: sandboxes.name }, "reaped orphaned sandboxes on boot");
  } catch (error) {
    // A failed reap is loud but not fatal: the next boot tries again.
    logger.error({ err: error }, "orphan reap failed on boot; continuing");
  }

  // ---- domain services ---------------------------------------------------
  const deps = createWorkerDeps({
    config,
    prisma,
    publisher,
    sandboxes,
    // One token cache for the process. The pipeline asks it for a checkout and
    // a pull request and never sees a token outside the RepoCheckout.
    github: createGitHubService(),
    logger,
  });

  const worker = createRunWorker(deps, { connection: queueConnection });

  worker.on("failed", (job, error) => {
    logger.error({ err: error, runId: job?.data.runId }, "job failed");
  });
  worker.on("error", (error) => {
    logger.error({ err: error }, "worker error");
  });

  logger.info(
    { queue: RUNS_QUEUE_NAME, provider: sandboxes.name },
    "worker listening",
  );

  installSignalHandlers({
    logger,
    worker,
    sandboxes,
    connections: [queueConnection, publisher],
  });
}

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

/**
 * Resolve `false` when `work` settles in time, `true` when the budget runs
 * out first. A rejection *after* the budget expired is swallowed: nobody is
 * left to receive it, and an unhandled rejection would take the process down
 * through `installProcessHandlers` mid-shutdown.
 */
async function withBudget(work: Promise<unknown>, ms: number): Promise<boolean> {
  let expired = false;
  const guarded = work.then(
    () => false,
    (error: unknown) => {
      if (expired) return false;
      throw error;
    },
  );

  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<boolean>((resolveBudget) => {
    timer = setTimeout(() => {
      expired = true;
      resolveBudget(true);
    }, ms);
    timer.unref();
  });

  try {
    return await Promise.race([guarded, budget]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function installSignalHandlers(runtime: WorkerRuntime): void {
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      runtime.logger.warn({ signal }, "second signal during shutdown; exiting now");
      process.exit(1);
    }
    shuttingDown = true;
    runtime.logger.info({ signal }, "shutting down");

    // Nothing below may hold the process open indefinitely. An agent run can
    // legitimately take half an hour; shutdown does not wait for it.
    const forceExit = setTimeout(() => {
      runtime.logger.fatal(
        { timeoutMs: SHUTDOWN_TIMEOUT_MS },
        "shutdown timed out; forcing exit",
      );
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    void (async () => {
      let exitCode = 0;

      // Step 1: stop taking new jobs and give the in-flight one a bounded
      // grace period. `close()` stops the fetch loop immediately and then
      // waits for active jobs; the budget is what stops a half-hour agent run
      // from holding the deploy open.
      try {
        const timedOut = await withBudget(runtime.worker.close(), JOB_DRAIN_TIMEOUT_MS);
        if (timedOut) {
          // Nothing is retried here: a second `close(true)` on a worker that
          // is already closing waits on the same promise and would only burn
          // the remaining budget. The run is abandoned instead — its sandbox
          // goes in step 2, the job stalls and BullMQ hands it to another
          // worker, and the Run row is still the authority on what happened.
          runtime.logger.warn(
            { timeoutMs: JOB_DRAIN_TIMEOUT_MS },
            "in-flight job did not finish in time; abandoning it",
          );
        }
      } catch (error) {
        exitCode = 1;
        runtime.logger.error({ err: error, step: "worker" }, "failed to close cleanly");
      }

      // Step 2: anything the provider still holds. This closes the common
      // shutdown path; SIGKILL and host resets are the reaper's job.
      const disposeAll = (runtime.sandboxes as { disposeAll?: () => Promise<void> })
        .disposeAll;
      if (typeof disposeAll === "function") {
        try {
          await withBudget(disposeAll.call(runtime.sandboxes), 5_000);
        } catch (error) {
          exitCode = 1;
          runtime.logger.error({ err: error, step: "sandboxes" }, "failed to close cleanly");
        }
      }

      // Step 3: the stores.
      for (const step of [
        {
          name: "redis",
          run: (): Promise<unknown> =>
            Promise.all(runtime.connections.map((connection) => closeRedis(connection))),
        },
        { name: "prisma", run: (): Promise<unknown> => disconnectPrisma() },
      ]) {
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

/** Only run the composition root when this file is the process entrypoint. */
const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  fileURLToPath(import.meta.url) === resolve(entrypoint)
) {
  main().catch((error: unknown) => {
    // Boot failed before a logger existed, or while building dependencies.
    process.stderr.write(`cloud-agent worker failed to start: ${String(error)}\n`);
    if (error instanceof Error && error.stack !== undefined) {
      process.stderr.write(`${error.stack}\n`);
    }
    process.exit(1);
  });
}
