/**
 * The Express application: middleware, auth seam, routes, error handling.
 *
 * Everything the app needs is injected. Nothing is constructed at module
 * scope - no PrismaClient, no Redis, no Queue - so tests build a full app
 * against fakes and the process entrypoint owns every real connection.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import helmet from "helmet";
import type { LogBus } from "../types.js";
import type { RunStatusBus } from "../logbus/redis-bus.js";
import type { RunCanceller, RunQueue } from "../queue/runs.js";
import {
  ApiError,
  createInstallationsRouter,
  createRunsRouter,
  getContext,
  setContext,
  type ApiErrorBody,
  type AuthUser,
  type InstallationStore,
  type RunStore,
} from "./routes/runs.js";
import {
  createGitHubWebhookRouter,
  type InstallationWebhookStore,
} from "./routes/github.js";

/** Narrow logger so pino is injected rather than imported. */
export interface Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/**
 * AUTH - DELIBERATELY MINIMAL, AND MARKED AS SUCH.
 *
 * A bearer token in, a user id out. That is the entire contract, and it is
 * the only thing the rest of the server knows about identity.
 *
 * TODO(auth): replace the injected implementation with real authentication
 * before this is exposed to anyone. Concretely, that means:
 *   - GitHub OAuth login issuing a signed, short-lived session (JWT with
 *     `kid` rotation, or an opaque session row in Postgres);
 *   - token revocation on logout and on installation removal;
 *   - CSRF protection for any cookie-borne variant;
 *   - rate limiting on the token-exchange endpoint.
 * The seam below does not change when that lands: only the implementation of
 * UserAuthenticator does. Nothing else in the server reads a token.
 */
export interface UserAuthenticator {
  /** Return null for any token that is absent, malformed, expired or unknown. */
  authenticate(token: string): Promise<AuthUser | null>;
}

/**
 * Development authenticator: the bearer token IS the user id, checked against
 * a known set. Good enough to keep routes closed in dev; not auth.
 *
 * TODO(auth): delete this once UserAuthenticator has a real implementation.
 */
export function createDevAuthenticator(validUserIds: Iterable<string>): UserAuthenticator {
  const allowed = new Set(validUserIds);
  return {
    async authenticate(token: string): Promise<AuthUser | null> {
      return allowed.has(token) ? { id: token } : null;
    },
  };
}

export interface GitHubWebhookConfig {
  /** GITHUB_WEBHOOK_SECRET. */
  readonly secret: string;
  readonly installations: InstallationWebhookStore;
}

export interface AppDeps {
  readonly runs: RunStore;
  readonly installations: InstallationStore;
  readonly queue: RunQueue;
  readonly canceller: RunCanceller;
  readonly logBus: LogBus;
  /** Optional: fans run status transitions out to watching browsers. */
  readonly statusBus?: RunStatusBus | undefined;
  /**
   * GitHub App webhook deliveries. Omit it and `POST /api/github/webhook` is
   * not mounted at all (what most tests want); supply it and the route is
   * served, authenticated by the HMAC signature alone.
   */
  readonly githubWebhooks?: GitHubWebhookConfig | undefined;
  readonly auth: UserAuthenticator;
  readonly logger: Logger;
  /** Max JSON body. Default 256kb; a run task is text, not a payload. */
  readonly jsonBodyLimit?: string;
  /**
   * Directory of the built web UI. Defaults to `<repo>/web`; pass null to
   * serve no static files (what the API tests do).
   */
  readonly webRoot?: string | null;
}

/** `<repo>/web`, resolved from this file in both src/ and dist/ layouts. */
export function defaultWebRoot(): string {
  return fileURLToPath(new URL("../../web/", import.meta.url));
}

const REQUEST_ID_HEADER = "x-request-id";
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** Assigns a request id and seeds the per-request context. */
export function requestContext(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const supplied = req.get(REQUEST_ID_HEADER);
    // Only accept a caller-supplied id if it is boring: it ends up in logs.
    const requestId =
      supplied !== undefined && SAFE_REQUEST_ID.test(supplied) ? supplied : randomUUID();
    setContext(res, { requestId });
    res.setHeader(REQUEST_ID_HEADER, requestId);
    next();
  };
}

/** Extracts a bearer token, or null. Never logs the token. */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/** Closes a route to anyone without a valid bearer token. */
export function requireUser(auth: UserAuthenticator): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req.get("authorization"));
    if (token === null) {
      next(ApiError.unauthorized("Missing bearer token."));
      return;
    }
    auth
      .authenticate(token)
      .then((user) => {
        if (user === null) {
          next(ApiError.unauthorized("Invalid or expired token."));
          return;
        }
        const ctx = getContext(res);
        setContext(res, { requestId: ctx.requestId, user });
        next();
      })
      .catch(next);
  };
}

interface BodyParserError extends Error {
  readonly type?: string;
  readonly status?: number;
}

/** Maps body-parser's errors onto our shape; everything else stays a 500. */
function classify(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const candidate = err as BodyParserError | null;
  if (candidate !== null && typeof candidate === "object") {
    if (candidate.type === "entity.too.large") {
      return new ApiError(413, "payload_too_large", "Request body too large.");
    }
    if (candidate.type === "entity.parse.failed") {
      return ApiError.badRequest("Malformed JSON body.");
    }
  }
  return new ApiError(500, "internal", "Internal server error.");
}

/**
 * The only place an error reaches the client.
 *
 * Rule: the response body is built from ApiError fields alone. The original
 * error - which may carry a stack, a Prisma query with parameters, or a
 * GitHub installation token embedded in a clone URL - is logged server-side
 * and never serialised to the client. An unrecognised error is always a
 * generic 500, because an unrecognised error is one whose message nobody has
 * audited.
 */
export function errorHandler(logger: Logger): express.ErrorRequestHandler {
  return (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const api = classify(err);
    let requestId = "unknown";
    try {
      requestId = getContext(res).requestId;
    } catch {
      // Context middleware never ran; carry on with a placeholder.
    }

    if (api.status >= 500) {
      logger.error({ err, requestId }, "request failed");
    } else {
      logger.warn({ requestId, status: api.status, code: api.code }, "request rejected");
    }

    const body: ApiErrorBody = {
      error: {
        code: api.code,
        message: api.message,
        requestId,
        ...(api.details === undefined ? {} : { details: api.details }),
      },
    };
    res.status(api.status).json(body);
  };
}

export function createApp(deps: AppDeps): Express {
  const app = express();

  // Trust the proxy only for the protocol/ip; we do not read forwarded auth.
  app.disable("x-powered-by");
  // Helmet's defaults stay as they are (default-src 'self', so every script
  // must be same-origin: the socket.io client is vendored into web/vendor by
  // `npm run copy-client`, not loaded from a CDN). The one addition is
  // connect-src, because the websocket upgrade is a ws:/wss: connection and
  // default-src would otherwise block it.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: { "connect-src": ["'self'", "ws:", "wss:"] },
      },
    }),
  );
  app.use(requestContext());

  // BEFORE express.json(), and deliberately so: the webhook signature is an
  // HMAC over the raw bytes, and the JSON parser destroys them. The router
  // installs express.raw() for itself, which marks the body as read so the
  // global parser below leaves it alone. It is also NOT behind requireUser:
  // GitHub carries no bearer token, the signature is the authentication.
  if (deps.githubWebhooks !== undefined) {
    app.use(
      "/api/github/webhook",
      createGitHubWebhookRouter({
        secret: deps.githubWebhooks.secret,
        installations: deps.githubWebhooks.installations,
        logger: deps.logger,
      }),
    );
  }

  app.use(express.json({ limit: deps.jsonBodyLimit ?? "256kb" }));

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  const guard = requireUser(deps.auth);

  app.use(
    "/api/runs",
    createRunsRouter({
      runs: deps.runs,
      installations: deps.installations,
      queue: deps.queue,
      canceller: deps.canceller,
      logBus: deps.logBus,
      statusBus: deps.statusBus,
      requireUser: guard,
    }),
  );

  app.use(
    "/api/installations",
    createInstallationsRouter({ installations: deps.installations, requireUser: guard }),
  );

  // Static UI last, so it can never shadow an API route, and so an unknown
  // /api/* path still produces a JSON 404 rather than index.html.
  const webRoot = deps.webRoot === undefined ? defaultWebRoot() : deps.webRoot;
  if (webRoot !== null) {
    app.use(express.static(webRoot));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      if (req.path.startsWith("/api/")) return next();
      res.sendFile(path.join(webRoot, "index.html"), (err: unknown) => {
        if (err) next();
      });
    });
  }

  app.use((_req: Request, _res: Response, next: NextFunction) => {
    next(ApiError.notFound("No such endpoint."));
  });
  app.use(errorHandler(deps.logger));

  return app;
}
