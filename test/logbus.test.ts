import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  MAX_EVENTS_PER_RUN_PER_SECOND,
  MAX_HISTORY_LIMIT,
  MAX_MESSAGE_CHARS,
  RedisLogBus,
  RedisStatusBus,
  channelFor,
  statusChannelFor,
  createPrismaLogStore,
  type LogStore,
  type RedisPublisher,
  type RedisSubscriber,
} from "../src/logbus/index.js";
import type { LogEvent, RunRecord } from "../src/types.js";

// ---------------------------------------------------------------------------
// Fakes: an in-memory Redis pub/sub hub and an in-memory LogLine table.
// ---------------------------------------------------------------------------

class FakeSubscriber implements RedisSubscriber {
  readonly channels = new Set<string>();
  readonly #listeners: Array<(channel: string, message: string) => void> = [];

  constructor(private readonly hub: FakeRedis) {}

  async subscribe(channel: string): Promise<unknown> {
    this.channels.add(channel);
    this.hub.attach(channel, this);
    return 1;
  }

  async unsubscribe(channel: string): Promise<unknown> {
    this.channels.delete(channel);
    this.hub.detach(channel, this);
    return 1;
  }

  on(_event: "message", listener: (channel: string, message: string) => void): unknown {
    this.#listeners.push(listener);
    return this;
  }

  deliver(channel: string, message: string): void {
    for (const listener of this.#listeners) listener(channel, message);
  }
}

class FakeRedis {
  readonly published: Array<{ channel: string; message: string }> = [];
  readonly #subs = new Map<string, Set<FakeSubscriber>>();

  readonly publisher: RedisPublisher = {
    publish: async (channel: string, message: string): Promise<number> => {
      this.published.push({ channel, message });
      const targets = this.#subs.get(channel);
      if (targets === undefined) return 0;
      for (const target of [...targets]) target.deliver(channel, message);
      return targets.size;
    },
  };

  subscriber(): FakeSubscriber {
    return new FakeSubscriber(this);
  }

  attach(channel: string, sub: FakeSubscriber): void {
    const set = this.#subs.get(channel) ?? new Set<FakeSubscriber>();
    set.add(sub);
    this.#subs.set(channel, set);
  }

  detach(channel: string, sub: FakeSubscriber): void {
    this.#subs.get(channel)?.delete(sub);
  }
}

class MemoryLogStore implements LogStore {
  readonly rows: LogEvent[] = [];
  appendError: Error | null = null;

  async append(event: LogEvent): Promise<void> {
    if (this.appendError !== null) throw this.appendError;
    this.rows.push(event);
  }

  async recent(runId: string, limit: number): Promise<LogEvent[]> {
    return this.rows
      .filter((row) => row.runId === runId)
      .slice(-limit)
      .reverse();
  }
}

function event(runId: string, message: string, ts = Date.now()): LogEvent {
  return { runId, ts, level: "info", source: "agent", message };
}

function harness(): { redis: FakeRedis; store: MemoryLogStore; bus: RedisLogBus } {
  const redis = new FakeRedis();
  const store = new MemoryLogStore();
  const bus = new RedisLogBus({
    publisher: redis.publisher,
    subscriber: redis.subscriber(),
    store,
  });
  return { redis, store, bus };
}

// ---------------------------------------------------------------------------

describe("RedisLogBus", () => {
  it("publishes to the run channel and persists the line", async () => {
    const { redis, store, bus } = harness();
    await bus.publish(event("run-1", "hello"));

    assert.equal(redis.published.length, 1);
    assert.equal(redis.published[0]?.channel, channelFor("run-1"));
    assert.deepEqual(JSON.parse(redis.published[0]?.message ?? "{}").message, "hello");
    assert.equal(store.rows.length, 1);
    assert.equal(store.rows[0]?.message, "hello");
  });

  it("delivers live events to subscribers of that run only", async () => {
    const { bus } = harness();
    const mine: LogEvent[] = [];
    const theirs: LogEvent[] = [];
    bus.subscribe("run-1", (e) => mine.push(e));
    bus.subscribe("run-2", (e) => theirs.push(e));

    await bus.publish(event("run-1", "mine"));

    assert.equal(mine.length, 1);
    assert.equal(mine[0]?.message, "mine");
    assert.equal(theirs.length, 0);
  });

  it("unsubscribe stops delivery and releases the redis channel", async () => {
    const redis = new FakeRedis();
    const subscriber = redis.subscriber();
    const bus = new RedisLogBus({ publisher: redis.publisher, subscriber, store: new MemoryLogStore() });

    const seen: LogEvent[] = [];
    const off = bus.subscribe("run-1", (e) => seen.push(e));
    await bus.publish(event("run-1", "before"));
    assert.equal(subscriber.channels.has(channelFor("run-1")), true);

    off();
    off(); // idempotent
    await bus.publish(event("run-1", "after"));

    assert.deepEqual(
      seen.map((e) => e.message),
      ["before"],
    );
    assert.equal(bus.subscriberCount("run-1"), 0);
    assert.equal(subscriber.channels.has(channelFor("run-1")), false);
  });

  it("keeps the channel open while any subscriber remains", async () => {
    const redis = new FakeRedis();
    const subscriber = redis.subscriber();
    const bus = new RedisLogBus({ publisher: redis.publisher, subscriber, store: new MemoryLogStore() });

    const first = bus.subscribe("run-1", () => {});
    bus.subscribe("run-1", () => {});
    first();

    assert.equal(bus.subscriberCount("run-1"), 1);
    assert.equal(subscriber.channels.has(channelFor("run-1")), true);
  });

  it("isolates a throwing handler from the rest of the fan-out", async () => {
    const { bus } = harness();
    const seen: string[] = [];
    bus.subscribe("run-1", () => {
      throw new Error("browser handler blew up");
    });
    bus.subscribe("run-1", (e) => seen.push(e.message));

    await bus.publish(event("run-1", "still delivered"));
    assert.deepEqual(seen, ["still delivered"]);
  });

  it("replays history oldest-first so a late browser can append", async () => {
    const { bus } = harness();
    await bus.publish(event("run-1", "one", 1_000));
    await bus.publish(event("run-1", "two", 2_000));
    await bus.publish(event("run-2", "other", 3_000));
    await bus.publish(event("run-1", "three", 4_000));

    const history = await bus.history("run-1");
    assert.deepEqual(
      history.map((e) => e.message),
      ["one", "two", "three"],
    );
  });

  it("caps history at MAX_HISTORY_LIMIT whatever the caller asks for", async () => {
    const store = new MemoryLogStore();
    const asked: number[] = [];
    const spy: LogStore = {
      append: (e) => store.append(e),
      recent: async (runId, limit) => {
        asked.push(limit);
        return store.recent(runId, limit);
      },
    };
    const redis = new FakeRedis();
    const bus = new RedisLogBus({ publisher: redis.publisher, subscriber: redis.subscriber(), store: spy });

    await bus.history("run-1", 10_000_000);
    await bus.history("run-1", 10);
    assert.deepEqual(asked, [MAX_HISTORY_LIMIT, 10]);
  });

  it("truncates an oversized line before it reaches Redis or Postgres", async () => {
    const { store, redis, bus } = harness();
    await bus.publish(event("run-1", "x".repeat(MAX_MESSAGE_CHARS + 5_000)));

    const persisted = store.rows[0]?.message ?? "";
    assert.ok(persisted.length < MAX_MESSAGE_CHARS + 100, "persisted line is bounded");
    assert.match(persisted, /\[truncated 5000 chars\]$/);
    assert.ok((redis.published[0]?.message.length ?? 0) < MAX_MESSAGE_CHARS + 300);
  });

  it("drops lines past the per-run rate cap instead of buffering them", async () => {
    const { store, bus } = harness();
    const over = MAX_EVENTS_PER_RUN_PER_SECOND + 50;
    for (let i = 0; i < over; i += 1) await bus.publish(event("run-hot", `line ${i}`));

    assert.equal(store.rows.length, MAX_EVENTS_PER_RUN_PER_SECOND);
    // A quiet run alongside it is unaffected: the cap is per run.
    await bus.publish(event("run-calm", "fine"));
    assert.equal(store.rows.filter((r) => r.runId === "run-calm").length, 1);
  });

  it("emits one gap marker when the rate window rolls over after drops", async () => {
    const { store, bus } = harness();
    for (let i = 0; i < MAX_EVENTS_PER_RUN_PER_SECOND + 7; i += 1) {
      await bus.publish(event("run-hot", `line ${i}`));
    }
    await sleep(1_050);
    await bus.publish(event("run-hot", "after the storm"));

    const markers = store.rows.filter((r) => r.message.startsWith("[logbus] dropped"));
    assert.equal(markers.length, 1);
    assert.equal(markers[0]?.level, "warn");
    assert.match(markers[0]?.message ?? "", /dropped 7 log line\(s\)/);
    assert.equal(store.rows[store.rows.length - 1]?.message, "after the storm");
  });

  it("survives one leg failing but reports when both do", async () => {
    const redis = new FakeRedis();
    const store = new MemoryLogStore();
    const bus = new RedisLogBus({ publisher: redis.publisher, subscriber: redis.subscriber(), store });

    store.appendError = new Error("postgres down");
    await bus.publish(event("run-1", "live only")); // tolerated
    assert.equal(redis.published.length, 1);

    const broken = new RedisLogBus({
      publisher: {
        publish: async () => {
          throw new Error("redis down");
        },
      },
      subscriber: redis.subscriber(),
      store,
    });
    await assert.rejects(() => broken.publish(event("run-1", "nowhere")), /failed to publish and persist/);
  });

  it("ignores malformed payloads on the channel", async () => {
    const redis = new FakeRedis();
    const subscriber = redis.subscriber();
    const bus = new RedisLogBus({ publisher: redis.publisher, subscriber, store: new MemoryLogStore() });

    const seen: LogEvent[] = [];
    bus.subscribe("run-1", (e) => seen.push(e));
    await redis.publisher.publish(channelFor("run-1"), "not json");
    await redis.publisher.publish(channelFor("run-1"), JSON.stringify({ runId: "run-1" }));

    assert.equal(seen.length, 0);
  });
});

describe("RedisStatusBus", () => {
  const record: RunRecord = {
    id: "run-1",
    status: "succeeded",
    request: {
      userId: "alice",
      installationId: 4242,
      repoFullName: "acme/widgets",
      baseBranch: "main",
      task: "ship it",
    },
    sandboxId: "sbx-1",
    branch: "agent/run-1",
    pullRequestUrl: "https://github.com/acme/widgets/pull/9",
    error: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    finishedAt: new Date("2026-01-01T00:05:00Z"),
  };

  it("round-trips a transition, dates included", async () => {
    const redis = new FakeRedis();
    const bus = new RedisStatusBus({ publisher: redis.publisher, subscriber: redis.subscriber() });
    const seen: RunRecord[] = [];
    bus.subscribeStatus("run-1", (r) => seen.push(r));

    await bus.publishStatus(record);

    assert.equal(redis.published[0]?.channel, statusChannelFor("run-1"));
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], record);
    assert.ok(seen[0]?.createdAt instanceof Date, "dates survive the wire");
  });

  it("delivers only to the matching run and stops after unsubscribe", async () => {
    const redis = new FakeRedis();
    const bus = new RedisStatusBus({ publisher: redis.publisher, subscriber: redis.subscriber() });
    const other: RunRecord[] = [];
    const mine: RunRecord[] = [];
    bus.subscribeStatus("run-2", (r) => other.push(r));
    const off = bus.subscribeStatus("run-1", (r) => mine.push(r));

    await bus.publishStatus(record);
    off();
    await bus.publishStatus(record);

    assert.equal(mine.length, 1);
    assert.equal(other.length, 0);
  });

  it("ignores a malformed transition", async () => {
    const redis = new FakeRedis();
    const bus = new RedisStatusBus({ publisher: redis.publisher, subscriber: redis.subscriber() });
    const seen: RunRecord[] = [];
    bus.subscribeStatus("run-1", (r) => seen.push(r));

    await redis.publisher.publish(statusChannelFor("run-1"), JSON.stringify({ id: "run-1" }));
    await redis.publisher.publish(statusChannelFor("run-1"), "{{{");

    assert.equal(seen.length, 0);
  });
});

describe("createPrismaLogStore", () => {
  it("maps rows both ways and never over-fetches", async () => {
    const created: unknown[] = [];
    const findArgs: Array<{ take: number }> = [];
    const store = createPrismaLogStore({
      logLine: {
        create: async (args) => {
          created.push(args);
          return args;
        },
        findMany: async (args) => {
          findArgs.push(args);
          return [
            { runId: "run-1", ts: new Date(5_000), level: "warn", source: "git", message: "b" },
            { runId: "run-1", ts: new Date(1_000), level: "nonsense", source: "git", message: "a" },
          ];
        },
      },
    });

    await store.append(event("run-1", "hi", 1_234));
    assert.deepEqual(created, [
      {
        data: {
          runId: "run-1",
          ts: new Date(1_234),
          level: "info",
          source: "agent",
          message: "hi",
        },
      },
    ]);

    const rows = await store.recent("run-1", 10_000_000);
    assert.equal(findArgs[0]?.take, MAX_HISTORY_LIMIT);
    assert.deepEqual(
      rows.map((r) => [r.level, r.ts]),
      [
        ["warn", 5_000],
        ["info", 1_000], // unknown level falls back rather than throwing
      ],
    );
  });
});

after(() => {
  // node:test keeps the process alive if anything lingers; nothing should.
});
