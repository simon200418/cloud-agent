/**
 * socket.io streaming for a run: live log lines and status transitions.
 *
 * A client connects with `io({ auth: { token } })`, emits `subscribe` with
 * `{ runId }`, and gets:
 *   1. an authorisation check - the run must belong to the authenticated user;
 *   2. membership of room `run:<id>`, joined only after that check passes;
 *   3. `log` events (a LogEvent) and `status` events (`{ run: RunRecord }`)
 *      for as long as it stays joined.
 *
 * NO HISTORY IS REPLAYED HERE, deliberately. The client subscribes first and
 * then backfills over GET /api/runs/:id/logs, de-duplicating the overlap
 * itself. Replaying on subscribe as well would double the oldest lines on
 * every reconnect - and reconnects are routine.
 */

import type { Server } from "socket.io";
import type { LogBus, RunRecord } from "../types.js";
import type { RunStatusBus } from "../logbus/redis-bus.js";
import type { AuthUser, RunStore } from "./routes/runs.js";
import type { Logger, UserAuthenticator } from "./app.js";

export const LOG_EVENT = "log";
export const STATUS_EVENT = "status";
export const SUBSCRIBE_EVENT = "subscribe";
export const UNSUBSCRIBE_EVENT = "unsubscribe";
export const SUBSCRIBED_EVENT = "subscribed";
export const ERROR_EVENT = "stream_error";

/** One socket may not watch more runs than this. */
export const MAX_ROOMS_PER_SOCKET = 20;

export function roomFor(runId: string): string {
  return `run:${runId}`;
}

/** The slice of a socket.io Socket this module uses. */
export interface SocketLike {
  readonly id: string;
  readonly handshake: {
    readonly auth?: Record<string, unknown> | undefined;
    readonly headers: Record<string, string | string[] | undefined>;
  };
  join(room: string): unknown;
  leave(room: string): unknown;
  emit(event: string, payload: unknown): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  disconnect(close?: boolean): unknown;
}

export interface SocketDeps {
  readonly runs: RunStore;
  readonly logBus: LogBus;
  /** Optional: without it, clients learn about transitions by polling. */
  readonly statusBus?: RunStatusBus | undefined;
  readonly auth: UserAuthenticator;
  readonly logger: Logger;
}

export type AuthorizeResult =
  | { readonly ok: true; readonly user: AuthUser }
  | { readonly ok: false; readonly code: "unauthorized" | "forbidden"; readonly message: string };

function tokenFromHandshake(socket: SocketLike): string | null {
  const fromAuth = socket.handshake.auth?.["token"];
  if (typeof fromAuth === "string" && fromAuth.length > 0) return fromAuth;
  const header = socket.handshake.headers["authorization"];
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match?.[1] ?? null;
}

/**
 * The whole point of this module's security: a socket may join `run:<id>`
 * only if the authenticated user owns that run. The store lookup is scoped by
 * user id, so a run belonging to someone else is indistinguishable from one
 * that does not exist.
 */
export async function authorizeRunAccess(
  deps: SocketDeps,
  socket: SocketLike,
  runId: string,
): Promise<AuthorizeResult> {
  const token = tokenFromHandshake(socket);
  if (token === null) {
    return { ok: false, code: "unauthorized", message: "Missing bearer token." };
  }
  const user = await deps.auth.authenticate(token);
  if (user === null) {
    return { ok: false, code: "unauthorized", message: "Invalid or expired token." };
  }
  const run = await deps.runs.findForUser(runId, user.id);
  if (run === null) {
    return { ok: false, code: "forbidden", message: "Run not found." };
  }
  return { ok: true, user };
}

function readRunId(payload: unknown): string | null {
  if (typeof payload === "string") return payload.length > 0 ? payload : null;
  if (payload !== null && typeof payload === "object") {
    const value = (payload as Record<string, unknown>)["runId"];
    if (typeof value === "string" && value.length > 0 && value.length <= 64) return value;
  }
  return null;
}

/**
 * Per-connection handler. Exported separately from the io wiring so tests can
 * drive it with a fake socket - no server, no client library.
 */
export function createConnectionHandler(deps: SocketDeps): (socket: SocketLike) => void {
  return (socket: SocketLike) => {
    const subscriptions = new Map<string, () => void>();

    const fail = (code: string, message: string, runId?: string): void => {
      socket.emit(ERROR_EVENT, { code, message, ...(runId === undefined ? {} : { runId }) });
    };

    const subscribe = async (payload: unknown): Promise<void> => {
      const runId = readRunId(payload);
      if (runId === null) {
        fail("bad_request", "Expected { runId }.");
        return;
      }
      if (subscriptions.has(runId)) return;
      if (subscriptions.size >= MAX_ROOMS_PER_SOCKET) {
        fail("too_many_subscriptions", `At most ${MAX_ROOMS_PER_SOCKET} runs per connection.`);
        return;
      }

      const auth = await authorizeRunAccess(deps, socket, runId);
      if (!auth.ok) {
        fail(auth.code, auth.message, runId);
        return;
      }

      // Join only after the ownership check, and only then start streaming.
      socket.join(roomFor(runId));
      const offLogs = deps.logBus.subscribe(runId, (event) => {
        socket.emit(LOG_EVENT, event);
      });
      const offStatus = deps.statusBus?.subscribeStatus(runId, (run: RunRecord) => {
        socket.emit(STATUS_EVENT, { run });
      });
      subscriptions.set(runId, () => {
        offLogs();
        offStatus?.();
      });

      // Acknowledgement only. History is the REST endpoint's job; replaying it
      // here too would duplicate the oldest lines on every reconnect.
      socket.emit(SUBSCRIBED_EVENT, { runId });
    };

    const release = (runId: string): void => {
      const unsubscribe = subscriptions.get(runId);
      if (unsubscribe === undefined) return;
      unsubscribe();
      subscriptions.delete(runId);
      socket.leave(roomFor(runId));
    };

    socket.on(SUBSCRIBE_EVENT, (payload: unknown) => {
      subscribe(payload).catch((err: unknown) => {
        deps.logger.error({ err, socketId: socket.id }, "socket: subscribe failed");
        fail("internal", "Subscription failed.");
      });
    });

    socket.on(UNSUBSCRIBE_EVENT, (payload: unknown) => {
      const runId = readRunId(payload);
      if (runId !== null) release(runId);
    });

    socket.on("disconnect", () => {
      for (const runId of [...subscriptions.keys()]) release(runId);
    });
  };
}

/** Wires the handler onto a real socket.io server. */
export function attachLogGateway(io: Server, deps: SocketDeps): void {
  const handler = createConnectionHandler(deps);
  io.on("connection", (socket) => {
    handler(socket as unknown as SocketLike);
  });
}
