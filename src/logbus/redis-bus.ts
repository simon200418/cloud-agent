/**
 * LogBus over Redis pub/sub (live fan-out) + Postgres (durable replay).
 *
 * Live path:   worker -> publish() -> Redis channel `logs:run:<id>` -> every
 *              API process holding subscribers for that run -> socket.io.
 * Replay path: publish() -> LogLine table -> history() for browsers that
 *              connected late or refreshed.
 *
 * BACK-PRESSURE (a chatty run must not blow up memory)
 * ----------------------------------------------------
 * Nothing in this class buffers an unbounded amount of anything. The four
 * explicit caps:
 *
 *  1. MAX_MESSAGE_CHARS - one log line is truncated before it is published or
 *     persisted. A single 50MB stack trace cannot become a 50MB Redis message
 *     or a 50MB row.
 *  2. MAX_EVENTS_PER_RUN_PER_SECOND - a per-run token window. A run that spews
 *     faster than this has the excess DROPPED, not queued. When the window
 *     rolls over, one synthetic `warn` event reports how many lines were lost,
 *     so the user sees a gap marker rather than silently missing output.
 *     Dropping is deliberate: queueing would move the memory problem into this
 *     process, and logs are the one thing in this system that may be lossy.
 *  3. MAX_HISTORY_LIMIT - history() can never be asked to materialise more
 *     than this many rows, whatever the caller passes.
 *  4. Subscriber handlers are invoked inside try/catch and are never awaited,
 *     so one slow or throwing browser handler cannot stall fan-out or retain
 *     events.
 *
 * There is no write batching. Each publish() does one INSERT. That trades
 * throughput for durability and, more importantly, for bounded memory: a
 * batching buffer is exactly the unbounded structure this class refuses to
 * own. If throughput becomes the binding constraint, the right fix is a
 * separate drain process reading the Redis stream, not a buffer here.
 */

import { z } from "zod";
import type { LogBus, LogEvent, LogLevel, RunRecord, RunStatus } from "../types.js";

// --- caps ------------------------------------------------------------------

/** One log line longer than this is truncated with a marker. */
export const MAX_MESSAGE_CHARS = 8_192;
/** Per-run publish ceiling. Excess within the window is dropped. */
export const MAX_EVENTS_PER_RUN_PER_SECOND = 200;
/** Hard ceiling on history() replay size. */
export const MAX_HISTORY_LIMIT = 2_000;
/** Default history() replay size when the caller does not ask for one. */
export const DEFAULT_HISTORY_LIMIT = 500;
/** Rate-limiter bookkeeping is swept once it exceeds this many live runs. */
const RATE_STATE_SWEEP_THRESHOLD = 1_000;
/** Rate-limiter entries idle for this long are discarded during a sweep. */
const RATE_STATE_IDLE_MS = 60_000;

const RATE_WINDOW_MS = 1_000;

// --- injected surfaces -----------------------------------------------------

/** The slice of ioredis used for publishing. */
export interface RedisPublisher {
  publish(channel: string, message: string): Promise<number>;
}

/**
 * The slice of ioredis used for subscribing. MUST be a connection dedicated to
 * subscription - ioredis puts a connection into subscriber mode and refuses
 * ordinary commands on it.
 */
export interface RedisSubscriber {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: "message", listener: (channel: string, message: string) => void): unknown;
}

/** The slice of the LogLine table this bus needs. */
export interface LogStore {
  append(event: LogEvent): Promise<void>;
  /** Most recent first, at most `limit` rows. */
  recent(runId: string, limit: number): Promise<LogEvent[]>;
}

/** Narrow logger so pino can be injected without importing it. */
export interface BusLogger {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface RedisLogBusDeps {
  readonly publisher: RedisPublisher;
  readonly subscriber: RedisSubscriber;
  readonly store: LogStore;
  readonly logger?: BusLogger;
  /** Channel prefix. Override to isolate environments on a shared Redis. */
  readonly channelPrefix?: string;
}

// --- wire format -----------------------------------------------------------

const logLevel: z.ZodType<LogLevel> = z.enum(["debug", "info", "warn", "error"]);

const logEventSchema = z.object({
  runId: z.string().min(1),
  ts: z.number().int().nonnegative(),
  level: logLevel,
  source: z.string().min(1),
  message: z.string(),
});

export function channelFor(runId: string, prefix = "logs:run:"): string {
  return `${prefix}${runId}`;
}

function truncate(message: string): string {
  if (message.length <= MAX_MESSAGE_CHARS) return message;
  const kept = message.slice(0, MAX_MESSAGE_CHARS);
  return `${kept}\n… [truncated ${message.length - MAX_MESSAGE_CHARS} chars]`;
}

interface RateState {
  windowStart: number;
  count: number;
  dropped: number;
}

// --- implementation --------------------------------------------------------

export class RedisLogBus implements LogBus {
  readonly #publisher: RedisPublisher;
  readonly #subscriber: RedisSubscriber;
  readonly #store: LogStore;
  readonly #logger: BusLogger | undefined;
  readonly #prefix: string;

  /** runId -> live handlers. Entry is deleted when the last handler leaves. */
  readonly #handlers = new Map<string, Set<(event: LogEvent) => void>>();
  /** runId -> rate window. Bounded by sweeping idle entries. */
  readonly #rate = new Map<string, RateState>();

  constructor(deps: RedisLogBusDeps) {
    this.#publisher = deps.publisher;
    this.#subscriber = deps.subscriber;
    this.#store = deps.store;
    this.#logger = deps.logger;
    this.#prefix = deps.channelPrefix ?? "logs:run:";
    this.#subscriber.on("message", (channel, message) => {
      this.#dispatch(channel, message);
    });
  }

  async publish(event: LogEvent): Promise<void> {
    const gate = this.#admit(event.runId);
    if (gate.drain !== null) await this.#emit(gate.drain);
    if (!gate.admitted) return;
    await this.#emit({ ...event, message: truncate(event.message) });
  }

  subscribe(runId: string, handler: (event: LogEvent) => void): () => void {
    let set = this.#handlers.get(runId);
    if (set === undefined) {
      set = new Set();
      this.#handlers.set(runId, set);
      // Fire and forget: a subscribe round-trip must not block the caller.
      // Events published before it lands are recovered by history().
      void Promise.resolve(this.#subscriber.subscribe(channelFor(runId, this.#prefix))).catch(
        (err: unknown) => this.#logger?.error({ err, runId }, "logbus: redis subscribe failed"),
      );
    }
    set.add(handler);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.#handlers.get(runId);
      if (current === undefined) return;
      current.delete(handler);
      if (current.size > 0) return;
      this.#handlers.delete(runId);
      void Promise.resolve(this.#subscriber.unsubscribe(channelFor(runId, this.#prefix))).catch(
        (err: unknown) => this.#logger?.error({ err, runId }, "logbus: redis unsubscribe failed"),
      );
    };
  }

  async history(runId: string, limit?: number): Promise<LogEvent[]> {
    const requested = limit ?? DEFAULT_HISTORY_LIMIT;
    const capped = Math.max(1, Math.min(Math.floor(requested), MAX_HISTORY_LIMIT));
    const rows = await this.#store.recent(runId, capped);
    // Store yields newest-first; browsers want to append in order.
    return rows.slice().reverse();
  }

  /** Live subscriber count for a run. Operational introspection only. */
  subscriberCount(runId: string): number {
    return this.#handlers.get(runId)?.size ?? 0;
  }

  async #emit(event: LogEvent): Promise<void> {
    const payload = JSON.stringify(event);
    const [live, durable] = await Promise.allSettled([
      this.#publisher.publish(channelFor(event.runId, this.#prefix), payload),
      this.#store.append(event),
    ]);

    if (live.status === "rejected") {
      this.#logger?.warn({ err: live.reason, runId: event.runId }, "logbus: redis publish failed");
    }
    if (durable.status === "rejected") {
      this.#logger?.warn({ err: durable.reason, runId: event.runId }, "logbus: persist failed");
    }
    // One leg failing is survivable - the other still carries the line. Both
    // failing means the log is gone, and the caller deserves to know.
    if (live.status === "rejected" && durable.status === "rejected") {
      throw new Error(`logbus: failed to publish and persist log for run ${event.runId}`);
    }
  }

  /**
   * Per-run rate window. Returns whether the event is admitted and, when a
   * window just rolled over with losses, the synthetic gap marker to emit.
   */
  #admit(runId: string): { admitted: boolean; drain: LogEvent | null } {
    const now = Date.now();
    const state = this.#rate.get(runId);

    if (state === undefined) {
      this.#maybeSweep(now);
      this.#rate.set(runId, { windowStart: now, count: 1, dropped: 0 });
      return { admitted: true, drain: null };
    }

    if (now - state.windowStart >= RATE_WINDOW_MS) {
      const lost = state.dropped;
      state.windowStart = now;
      state.count = 1;
      state.dropped = 0;
      return {
        admitted: true,
        drain:
          lost > 0
            ? {
                runId,
                ts: now,
                level: "warn",
                source: "system",
                message: `[logbus] dropped ${lost} log line(s): run exceeded ${MAX_EVENTS_PER_RUN_PER_SECOND} lines/second`,
              }
            : null,
      };
    }

    if (state.count >= MAX_EVENTS_PER_RUN_PER_SECOND) {
      state.dropped += 1;
      return { admitted: false, drain: null };
    }

    state.count += 1;
    return { admitted: true, drain: null };
  }

  #maybeSweep(now: number): void {
    if (this.#rate.size < RATE_STATE_SWEEP_THRESHOLD) return;
    for (const [runId, state] of this.#rate) {
      if (now - state.windowStart > RATE_STATE_IDLE_MS) this.#rate.delete(runId);
    }
  }

  #dispatch(channel: string, raw: string): void {
    if (!channel.startsWith(this.#prefix)) return;
    const runId = channel.slice(this.#prefix.length);
    const set = this.#handlers.get(runId);
    if (set === undefined || set.size === 0) return;

    let event: LogEvent;
    try {
      event = logEventSchema.parse(JSON.parse(raw));
    } catch (err: unknown) {
      this.#logger?.warn({ err, channel }, "logbus: dropped malformed message");
      return;
    }

    // Snapshot: a handler may unsubscribe itself while we iterate.
    for (const handler of [...set]) {
      try {
        handler(event);
      } catch (err: unknown) {
        this.#logger?.warn({ err, runId }, "logbus: subscriber handler threw");
      }
    }
  }
}

// --- Status fan-out --------------------------------------------------------

/**
 * Run status transitions, fanned out the same way logs are.
 *
 * Separate from LogBus on purpose: LogEvent is an append-only text stream with
 * a lossy rate cap, and a status transition must never be dropped or
 * truncated. Transitions are also rare - a handful per run - so none of the
 * back-pressure machinery above applies. There is no durable copy here: the
 * Run row is the durable copy, and a browser that missed a transition reads it
 * from GET /api/runs/:id.
 */
export interface RunStatusBus {
  publishStatus(record: RunRecord): Promise<void>;
  subscribeStatus(runId: string, handler: (record: RunRecord) => void): () => void;
}

const STATUS_PREFIX = "status:run:";

export function statusChannelFor(runId: string, prefix = STATUS_PREFIX): string {
  return `${prefix}${runId}`;
}

const runStatus: z.ZodType<RunStatus> = z.enum([
  "queued",
  "starting",
  "cloning",
  "running",
  "pushing",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);

const runRecordSchema = z.object({
  id: z.string().min(1),
  status: runStatus,
  request: z.object({
    userId: z.string(),
    installationId: z.number().int(),
    repoFullName: z.string(),
    baseBranch: z.string(),
    task: z.string(),
  }),
  sandboxId: z.string().nullable(),
  branch: z.string().nullable(),
  pullRequestUrl: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.coerce.date(),
  finishedAt: z.coerce.date().nullable(),
});

export interface RedisStatusBusDeps {
  readonly publisher: RedisPublisher;
  readonly subscriber: RedisSubscriber;
  readonly logger?: BusLogger;
  readonly channelPrefix?: string;
}

export class RedisStatusBus implements RunStatusBus {
  readonly #publisher: RedisPublisher;
  readonly #subscriber: RedisSubscriber;
  readonly #logger: BusLogger | undefined;
  readonly #prefix: string;
  readonly #handlers = new Map<string, Set<(record: RunRecord) => void>>();

  constructor(deps: RedisStatusBusDeps) {
    this.#publisher = deps.publisher;
    this.#subscriber = deps.subscriber;
    this.#logger = deps.logger;
    this.#prefix = deps.channelPrefix ?? STATUS_PREFIX;
    this.#subscriber.on("message", (channel, message) => {
      this.#dispatch(channel, message);
    });
  }

  async publishStatus(record: RunRecord): Promise<void> {
    await this.#publisher.publish(
      statusChannelFor(record.id, this.#prefix),
      JSON.stringify(record),
    );
  }

  subscribeStatus(runId: string, handler: (record: RunRecord) => void): () => void {
    let set = this.#handlers.get(runId);
    if (set === undefined) {
      set = new Set();
      this.#handlers.set(runId, set);
      void Promise.resolve(this.#subscriber.subscribe(statusChannelFor(runId, this.#prefix))).catch(
        (err: unknown) => this.#logger?.error({ err, runId }, "statusbus: subscribe failed"),
      );
    }
    set.add(handler);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.#handlers.get(runId);
      if (current === undefined) return;
      current.delete(handler);
      if (current.size > 0) return;
      this.#handlers.delete(runId);
      void Promise.resolve(
        this.#subscriber.unsubscribe(statusChannelFor(runId, this.#prefix)),
      ).catch((err: unknown) => this.#logger?.error({ err, runId }, "statusbus: unsubscribe failed"));
    };
  }

  #dispatch(channel: string, raw: string): void {
    if (!channel.startsWith(this.#prefix)) return;
    const runId = channel.slice(this.#prefix.length);
    const set = this.#handlers.get(runId);
    if (set === undefined || set.size === 0) return;

    let record: RunRecord;
    try {
      record = runRecordSchema.parse(JSON.parse(raw));
    } catch (err: unknown) {
      this.#logger?.warn({ err, channel }, "statusbus: dropped malformed message");
      return;
    }
    for (const handler of [...set]) {
      try {
        handler(record);
      } catch (err: unknown) {
        this.#logger?.warn({ err, runId }, "statusbus: subscriber handler threw");
      }
    }
  }
}

// --- Prisma-backed LogStore ------------------------------------------------

/**
 * The shape of the generated Prisma client we rely on. Declared structurally
 * (and loosely) on purpose: the client is not generated at build time here,
 * and tests inject a fake.
 */
export interface PrismaLogLineClient {
  logLine: {
    create(args: {
      data: { runId: string; ts: Date; level: string; source: string; message: string };
    }): Promise<unknown>;
    findMany(args: {
      where: { runId: string };
      orderBy: { id: "desc" };
      take: number;
    }): Promise<
      ReadonlyArray<{ runId: string; ts: Date; level: string; source: string; message: string }>
    >;
  };
}

function coerceLevel(value: string): LogLevel {
  const parsed = logLevel.safeParse(value);
  return parsed.success ? parsed.data : "info";
}

export function createPrismaLogStore(prisma: PrismaLogLineClient): LogStore {
  return {
    async append(event: LogEvent): Promise<void> {
      await prisma.logLine.create({
        data: {
          runId: event.runId,
          ts: new Date(event.ts),
          level: event.level,
          source: event.source,
          message: event.message,
        },
      });
    },
    async recent(runId: string, limit: number): Promise<LogEvent[]> {
      const rows = await prisma.logLine.findMany({
        where: { runId },
        orderBy: { id: "desc" },
        take: Math.min(limit, MAX_HISTORY_LIMIT),
      });
      return rows.map((row) => ({
        runId: row.runId,
        ts: row.ts.getTime(),
        level: coerceLevel(row.level),
        source: row.source,
        message: row.message,
      }));
    },
  };
}
