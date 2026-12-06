/**
 * REST surface for runs, plus the small HTTP kernel the rest of the server
 * shares (ApiError, request context, store interfaces).
 *
 * The kernel lives here rather than in app.ts so the module graph stays a DAG:
 *   index.ts -> app.ts -> routes/runs.ts
 *   index.ts -> socket.ts -> routes/runs.ts
 * Nothing imports app.ts, so there is no cycle to reason about at load time.
 *
 * Every DB dependency is a narrow interface, not a generated Prisma model
 * type. The Prisma client is generated at deploy time, and tests inject fakes.
 */

import express from "express";
import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { z } from "zod";
import type { LogBus, LogEvent, RunRecord, RunStatus } from "../../types.js";
import type { RunStatusBus } from "../../logbus/redis-bus.js";
import { enqueueRun, type RunCanceller, type RunQueue } from "../../queue/runs.js";

// ---------------------------------------------------------------------------
// HTTP kernel
// ---------------------------------------------------------------------------

export type ApiErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "internal";

/** The response body every failure produces. No stacks, no causes, no tokens. */
export interface ApiErrorBody {
  readonly error: {
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly requestId: string;
    readonly details?: unknown;
  };
}

/**
 * An error whose message is safe to show a client. Anything thrown that is NOT
 * an ApiError is reported as a generic 500 - that is the rule that keeps
 * stack traces and installation tokens off the wire.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static badRequest(message: string, details?: unknown): ApiError {
    return new ApiError(400, "bad_request", message, details);
  }
  static unauthorized(message = "Authentication required."): ApiError {
    return new ApiError(401, "unauthorized", message);
  }
  static forbidden(message = "Not permitted."): ApiError {
    return new ApiError(403, "forbidden", message);
  }
  static notFound(message = "Not found."): ApiError {
    return new ApiError(404, "not_found", message);
  }
  static conflict(message: string): ApiError {
    return new ApiError(409, "conflict", message);
  }
}

export interface AuthUser {
  readonly id: string;
}

export interface RequestContext {
  readonly requestId: string;
  user?: AuthUser;
}

const CONTEXT_KEY = "ctx";

export function setContext(res: Response, ctx: RequestContext): void {
  (res.locals as Record<string, unknown>)[CONTEXT_KEY] = ctx;
}

export function getContext(res: Response): RequestContext {
  const ctx = (res.locals as Record<string, unknown>)[CONTEXT_KEY];
  if (ctx === undefined) throw new Error("request context missing: mount requestContext() first");
  return ctx as RequestContext;
}

/** The authenticated user, or a 401. Routes behind requireUser always get one. */
export function requireContextUser(res: Response): AuthUser {
  const user = getContext(res).user;
  if (user === undefined) throw ApiError.unauthorized();
  return user;
}

/** Express 4 does not forward async rejections. This does. */
export function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

// ---------------------------------------------------------------------------
// Store interfaces (the only DB surface the server knows about)
// ---------------------------------------------------------------------------

export interface RunRow {
  readonly id: string;
  readonly status: RunStatus;
  readonly task: string;
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly headBranch: string | null;
  readonly pullRequestUrl: string | null;
  readonly error: string | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
  readonly userId: string;
  readonly installationId: string;
  /** Resolved so RunRequest.installationId (the GitHub id) can be rebuilt. */
  readonly installation: { readonly githubId: number };
  readonly sandbox?: { readonly externalId: string } | null;
}

export interface CreateRunInput {
  readonly userId: string;
  readonly installationId: string;
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly task: string;
}

export interface ListRunsInput {
  readonly userId: string;
  readonly take: number;
  readonly cursor?: string | undefined;
}

export interface RunStore {
  create(input: CreateRunInput): Promise<RunRow>;
  /** Scoped by user on purpose: ownership is enforced in the query. */
  findForUser(runId: string, userId: string): Promise<RunRow | null>;
  listForUser(input: ListRunsInput): Promise<RunRow[]>;
  markCancelled(runId: string): Promise<RunRow>;
}

export interface InstallationRow {
  readonly id: string;
  readonly githubId: number;
  readonly accountLogin: string;
}

export interface InstallationStore {
  /** Must be scoped by user: one user may not run against another's install. */
  findForUser(githubId: number, userId: string): Promise<InstallationRow | null>;
  /** Everything this user may launch a run against. */
  listForUser(userId: string): Promise<InstallationRow[]>;
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

export function toRunRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    status: row.status,
    request: {
      userId: row.userId,
      installationId: row.installation.githubId,
      repoFullName: row.repoFullName,
      baseBranch: row.baseBranch,
      task: row.task,
    },
    sandboxId: row.sandbox?.externalId ?? null,
    branch: row.headBranch,
    pullRequestUrl: row.pullRequestUrl,
    error: row.error,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
  };
}

/** A run in one of these states will never move again. */
export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const REPO_FULL_NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH = /^[A-Za-z0-9._\-/]+$/;

export const createRunSchema = z.object({
  /** The GitHub installation id (Installation.githubId), not our row id. */
  installationId: z.number().int().positive(),
  repoFullName: z.string().regex(REPO_FULL_NAME, "expected owner/repo"),
  baseBranch: z.string().min(1).max(255).regex(BRANCH, "invalid branch name"),
  task: z.string().min(1).max(20_000),
});

export const listRunsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(64).optional(),
});

export const runIdSchema = z.object({ id: z.string().min(1).max(64) });

export const logsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(2_000).default(500),
});

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  // Field-level issues are safe to echo: they describe the request, not us.
  throw ApiError.badRequest("Request validation failed.", result.error.issues);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export interface RunsRouterDeps {
  readonly runs: RunStore;
  readonly installations: InstallationStore;
  readonly queue: RunQueue;
  readonly canceller: RunCanceller;
  readonly logBus: LogBus;
  /** Optional: broadcasts transitions this process makes (cancel). */
  readonly statusBus?: RunStatusBus | undefined;
  /** Applied to every route below. Supplied by app.ts. */
  readonly requireUser: RequestHandler;
}

/** GET /api/installations - what the user may launch a run against. */
export function createInstallationsRouter(deps: {
  installations: InstallationStore;
  requireUser: RequestHandler;
}): Router {
  const router = express.Router();
  router.use(deps.requireUser);
  router.get(
    "/",
    asyncRoute(async (_req, res) => {
      const user = requireContextUser(res);
      const rows = await deps.installations.listForUser(user.id);
      res.json({
        installations: rows.map((row) => ({
          id: row.id,
          githubId: row.githubId,
          accountLogin: row.accountLogin,
        })),
      });
    }),
  );
  return router;
}

export function createRunsRouter(deps: RunsRouterDeps): Router {
  const router = express.Router();
  router.use(deps.requireUser);

  // POST /api/runs
  router.post(
    "/",
    asyncRoute(async (req, res) => {
      const user = requireContextUser(res);
      const body = parse(createRunSchema, req.body);

      const installation = await deps.installations.findForUser(body.installationId, user.id);
      if (installation === null) {
        // 404 rather than 403: do not confirm that someone else's
        // installation exists.
        throw ApiError.notFound("Installation not found.");
      }

      const row = await deps.runs.create({
        userId: user.id,
        installationId: installation.id,
        repoFullName: body.repoFullName,
        baseBranch: body.baseBranch,
        task: body.task,
      });

      const record = toRunRecord(row);
      await enqueueRun(deps.queue, row.id, record.request);
      res.status(201).json({ run: record });
    }),
  );

  // GET /api/runs
  router.get(
    "/",
    asyncRoute(async (req, res) => {
      const user = requireContextUser(res);
      const query = parse(listRunsSchema, req.query);

      // Over-fetch by one to learn whether another page exists without a count.
      const rows = await deps.runs.listForUser({
        userId: user.id,
        take: query.limit + 1,
        cursor: query.cursor,
      });
      const page = rows.slice(0, query.limit);
      const nextCursor = rows.length > query.limit ? (page[page.length - 1]?.id ?? null) : null;

      res.json({ runs: page.map(toRunRecord), nextCursor });
    }),
  );

  // GET /api/runs/:id
  router.get(
    "/:id",
    asyncRoute(async (req, res) => {
      const user = requireContextUser(res);
      const { id } = parse(runIdSchema, req.params);
      const row = await deps.runs.findForUser(id, user.id);
      if (row === null) throw ApiError.notFound("Run not found.");
      res.json({ run: toRunRecord(row) });
    }),
  );

  // POST /api/runs/:id/cancel
  router.post(
    "/:id/cancel",
    asyncRoute(async (req, res) => {
      const user = requireContextUser(res);
      const { id } = parse(runIdSchema, req.params);
      const row = await deps.runs.findForUser(id, user.id);
      if (row === null) throw ApiError.notFound("Run not found.");
      if (TERMINAL_STATUSES.has(row.status)) {
        throw ApiError.conflict(`Run already ${row.status}.`);
      }

      // Row first: it is the authority a worker consults at its checkpoints,
      // so it must be true before any signal goes out.
      const cancelled = await deps.runs.markCancelled(id);
      await deps.canceller.cancel(id);
      const record = toRunRecord(cancelled);
      // Tell every watching browser now rather than at its next poll.
      await deps.statusBus?.publishStatus(record);
      res.json({ run: record });
    }),
  );

  // GET /api/runs/:id/logs
  router.get(
    "/:id/logs",
    asyncRoute(async (req, res) => {
      const user = requireContextUser(res);
      const { id } = parse(runIdSchema, req.params);
      const query = parse(logsQuerySchema, req.query);
      const row = await deps.runs.findForUser(id, user.id);
      if (row === null) throw ApiError.notFound("Run not found.");

      const events: LogEvent[] = await deps.logBus.history(id, query.limit);
      res.json({ logs: events });
    }),
  );

  return router;
}

// ---------------------------------------------------------------------------
// Prisma adapters
// ---------------------------------------------------------------------------

/**
 * Loosely typed on purpose: `@prisma/client` is generated at deploy time, so
 * this file cannot depend on the generated delegates. A real PrismaClient
 * satisfies this structurally.
 */
export interface PrismaRunClient {
  run: {
    create(args: unknown): Promise<unknown>;
    findFirst(args: unknown): Promise<unknown>;
    findMany(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
  };
  installation: {
    findFirst(args: unknown): Promise<unknown>;
    findMany(args: unknown): Promise<unknown>;
  };
}

const RUN_SELECTION = {
  installation: { select: { githubId: true } },
  sandbox: { select: { externalId: true } },
} as const;

export function createPrismaRunStore(prisma: PrismaRunClient): RunStore {
  return {
    async create(input: CreateRunInput): Promise<RunRow> {
      return (await prisma.run.create({
        data: {
          userId: input.userId,
          installationId: input.installationId,
          repoFullName: input.repoFullName,
          baseBranch: input.baseBranch,
          task: input.task,
          status: "queued",
        },
        include: RUN_SELECTION,
      })) as RunRow;
    },

    async findForUser(runId: string, userId: string): Promise<RunRow | null> {
      return (await prisma.run.findFirst({
        where: { id: runId, userId },
        include: RUN_SELECTION,
      })) as RunRow | null;
    },

    async listForUser(input: ListRunsInput): Promise<RunRow[]> {
      return (await prisma.run.findMany({
        where: { userId: input.userId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: input.take,
        include: RUN_SELECTION,
        ...(input.cursor === undefined ? {} : { cursor: { id: input.cursor }, skip: 1 }),
      })) as RunRow[];
    },

    async markCancelled(runId: string): Promise<RunRow> {
      return (await prisma.run.update({
        where: { id: runId },
        data: { status: "cancelled", finishedAt: new Date() },
        include: RUN_SELECTION,
      })) as RunRow;
    },
  };
}

const INSTALLATION_SELECTION = { id: true, githubId: true, accountLogin: true } as const;

export function createPrismaInstallationStore(prisma: PrismaRunClient): InstallationStore {
  return {
    async findForUser(githubId: number, userId: string): Promise<InstallationRow | null> {
      return (await prisma.installation.findFirst({
        where: { githubId, userId },
        select: INSTALLATION_SELECTION,
      })) as InstallationRow | null;
    },

    async listForUser(userId: string): Promise<InstallationRow[]> {
      return (await prisma.installation.findMany({
        where: { userId },
        orderBy: { accountLogin: "asc" },
        select: INSTALLATION_SELECTION,
      })) as InstallationRow[];
    },
  };
}
