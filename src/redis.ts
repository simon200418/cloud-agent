/**
 * Redis connection factory.
 *
 * Four connections, because none of these uses can share one:
 *
 *   - `queue`      BullMQ. It blocks on BRPOPLPUSH, so it **requires**
 *                  `maxRetriesPerRequest: null`; with ioredis's default of 20
 *                  the blocking read is aborted and the worker throws.
 *   - `subscriber` Once a connection enters subscriber mode it can issue no
 *                  other commands, so the log bus needs its own.
 *   - `statusSubscriber` The status bus needs its own for the same reason: a
 *                  subscriber-mode connection is owned by whoever installed
 *                  the `message` listener, and both buses dispatch by channel
 *                  prefix, so sharing one would cross their streams.
 *   - `publisher`  Ordinary commands alongside the active subscribers. Both
 *                  buses publish through it; publishing is not exclusive.
 */

import { Redis, type RedisOptions } from "ioredis";

export type { Redis, RedisOptions };

/** Options every connection in this process shares. */
const BASE_OPTIONS: RedisOptions = {
  // Keep retrying rather than dying: a Redis restart should not kill the API.
  retryStrategy: (attempt: number) => Math.min(attempt * 200, 5000),
  enableAutoPipelining: true,
};

/**
 * A connection safe to hand to BullMQ.
 *
 * `maxRetriesPerRequest: null` is not a preference. BullMQ refuses the
 * connection without it, because its workers hold blocking commands open for
 * longer than ioredis's retry budget allows.
 */
export function createQueueConnection(url: string, overrides: RedisOptions = {}): Redis {
  return new Redis(url, {
    ...BASE_OPTIONS,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    enableAutoPipelining: false,
    ...overrides,
  });
}

/** A connection for pub/sub: one per role, never shared with the queue. */
export function createPubSubConnection(url: string, overrides: RedisOptions = {}): Redis {
  return new Redis(url, {
    ...BASE_OPTIONS,
    maxRetriesPerRequest: null,
    ...overrides,
  });
}

export interface RedisConnections {
  /** For BullMQ queues and workers. */
  readonly queue: Redis;
  /** Publishes log events. Ordinary commands allowed. */
  readonly publisher: Redis;
  /** Subscribed connection for the log bus. Cannot issue ordinary commands. */
  readonly subscriber: Redis;
  /**
   * Subscribed connection for the status bus. Separate from `subscriber`
   * because ioredis puts a connection into subscriber mode exclusively.
   */
  readonly statusSubscriber: Redis;
  /** Idempotent. Quits all four, forcing a disconnect if quit hangs. */
  closeAll(): Promise<void>;
}

export function createRedisConnections(url: string, overrides: RedisOptions = {}): RedisConnections {
  const queue = createQueueConnection(url, overrides);
  const publisher = createPubSubConnection(url, overrides);
  const subscriber = createPubSubConnection(url, overrides);
  const statusSubscriber = createPubSubConnection(url, overrides);
  let closed = false;

  return {
    queue,
    publisher,
    subscriber,
    statusSubscriber,
    async closeAll(): Promise<void> {
      if (closed) return;
      closed = true;
      await Promise.all([
        closeRedis(queue),
        closeRedis(publisher),
        closeRedis(subscriber),
        closeRedis(statusSubscriber),
      ]);
    },
  };
}

/** Graceful close with a hard fallback, so shutdown cannot hang on Redis. */
export async function closeRedis(connection: Redis, timeoutMs = 2000): Promise<void> {
  if (connection.status === "end") return;
  try {
    await Promise.race([
      connection.quit(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, timeoutMs).unref();
      }),
    ]);
  } catch {
    // QUIT fails when the socket is already gone; the disconnect below is enough.
  } finally {
    connection.disconnect();
  }
}
