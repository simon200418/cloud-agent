/**
 * Composition root for the HTTP + websocket process.
 *
 * `createServer(deps)` builds everything and connects nothing: the caller
 * supplies the stores, the queue, the log bus and the authenticator. The
 * entrypoint that owns PrismaClient and Redis lives above this file.
 */

import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import { Server as IOServer, type ServerOptions } from "socket.io";
import { createApp, type AppDeps } from "./app.js";
import { attachLogGateway } from "./socket.js";

export interface CreateServerDeps extends AppDeps {
  /** Passed through to socket.io; set `cors` for a browser on another origin. */
  readonly socketOptions?: Partial<ServerOptions>;
}

export interface RunningServer {
  readonly app: Express;
  readonly httpServer: HttpServer;
  readonly io: IOServer;
  /** Resolves with the bound port (useful when listening on 0). */
  listen(port: number, host?: string): Promise<number>;
  /** Closes sockets then HTTP. Safe to call twice. */
  close(): Promise<void>;
}

export function createServer(deps: CreateServerDeps): RunningServer {
  const app = createApp(deps);
  const httpServer = createHttpServer(app);
  const io = new IOServer(httpServer, deps.socketOptions ?? {});

  attachLogGateway(io, {
    runs: deps.runs,
    logBus: deps.logBus,
    statusBus: deps.statusBus,
    auth: deps.auth,
    logger: deps.logger,
  });

  let closed = false;

  return {
    app,
    httpServer,
    io,
    listen(port: number, host?: string): Promise<number> {
      return new Promise<number>((resolve, reject) => {
        httpServer.once("error", reject);
        const onReady = (): void => {
          httpServer.removeListener("error", reject);
          const address = httpServer.address();
          resolve(typeof address === "object" && address !== null ? (address as AddressInfo).port : port);
        };
        if (host === undefined) httpServer.listen(port, onReady);
        else httpServer.listen(port, host, onReady);
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await io.close();
      await new Promise<void>((resolve) => {
        httpServer.close(() => {
          resolve();
        });
      });
    },
  };
}

export {
  createApp,
  createDevAuthenticator,
  defaultWebRoot,
  errorHandler,
  requireUser,
  requestContext,
} from "./app.js";
export type { AppDeps, GitHubWebhookConfig, Logger, UserAuthenticator } from "./app.js";
export {
  createGitHubWebhookRouter,
  createPrismaInstallationWebhookStore,
} from "./routes/github.js";
export type {
  GitHubWebhookDeps,
  InstallationWebhookStore,
  PrismaInstallationWebhookClient,
  WebhookAck,
} from "./routes/github.js";
export {
  attachLogGateway,
  authorizeRunAccess,
  createConnectionHandler,
  roomFor,
} from "./socket.js";
export type { SocketDeps, SocketLike } from "./socket.js";
export {
  ApiError,
  createInstallationsRouter,
  createPrismaInstallationStore,
  createPrismaRunStore,
  createRunsRouter,
  toRunRecord,
} from "./routes/runs.js";
export type {
  ApiErrorBody,
  AuthUser,
  CreateRunInput,
  InstallationRow,
  InstallationStore,
  ListRunsInput,
  RunRow,
  RunStore,
} from "./routes/runs.js";
