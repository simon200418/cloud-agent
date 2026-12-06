import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createApp, createDevAuthenticator, type Logger } from "../src/server/app.js";
import {
  createConnectionHandler,
  roomFor,
  type SocketDeps,
  type SocketLike,
} from "../src/server/socket.js";
import type {
  CreateRunInput,
  InstallationRow,
  InstallationStore,
  ListRunsInput,
  RunRow,
  RunStore,
} from "../src/server/routes/runs.js";
import type { InstallationWebhookStore } from "../src/server/routes/github.js";
import { signPayload } from "../src/github/webhooks.js";
import type { RunCanceller, RunJobData, RunQueue } from "../src/queue/runs.js";
import type { RunStatusBus } from "../src/logbus/index.js";
import type { LogBus, LogEvent, RunRecord, RunStatus } from "../src/types.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeRow(partial: Partial<RunRow> & { id: string; userId: string }): RunRow {
  return {
    status: "queued",
    task: "do the thing",
    repoFullName: "acme/widgets",
    baseBranch: "main",
    headBranch: null,
    pullRequestUrl: null,
    error: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    startedAt: null,
    finishedAt: null,
    installationId: "inst-row-1",
    installation: { githubId: 4242 },
    sandbox: null,
    ...partial,
  };
}

class FakeRunStore implements RunStore {
  readonly rows: RunRow[] = [];
  created: CreateRunInput[] = [];
  failWith: Error | null = null;
  #seq = 0;

  async create(input: CreateRunInput): Promise<RunRow> {
    if (this.failWith !== null) throw this.failWith;
    this.created.push(input);
    this.#seq += 1;
    const row = makeRow({
      id: `run-new-${this.#seq}`,
      userId: input.userId,
      installationId: input.installationId,
      repoFullName: input.repoFullName,
      baseBranch: input.baseBranch,
      task: input.task,
    });
    this.rows.unshift(row);
    return row;
  }

  async findForUser(runId: string, userId: string): Promise<RunRow | null> {
    if (this.failWith !== null) throw this.failWith;
    return this.rows.find((r) => r.id === runId && r.userId === userId) ?? null;
  }

  async listForUser(input: ListRunsInput): Promise<RunRow[]> {
    const mine = this.rows.filter((r) => r.userId === input.userId);
    const start = input.cursor === undefined ? 0 : mine.findIndex((r) => r.id === input.cursor) + 1;
    return mine.slice(start, start + input.take);
  }

  async markCancelled(runId: string): Promise<RunRow> {
    const index = this.rows.findIndex((r) => r.id === runId);
    const existing = this.rows[index];
    if (existing === undefined) throw new Error("no such run");
    const updated: RunRow = { ...existing, status: "cancelled", finishedAt: new Date() };
    this.rows[index] = updated;
    return updated;
  }
}

class FakeInstallationStore implements InstallationStore {
  constructor(private readonly rows: Array<InstallationRow & { userId: string }>) {}

  async findForUser(githubId: number, userId: string): Promise<InstallationRow | null> {
    const found = this.rows.find((r) => r.githubId === githubId && r.userId === userId);
    return found === undefined ? null : strip(found);
  }

  async listForUser(userId: string): Promise<InstallationRow[]> {
    return this.rows.filter((r) => r.userId === userId).map(strip);
  }
}

function strip(row: InstallationRow & { userId: string }): InstallationRow {
  return { id: row.id, githubId: row.githubId, accountLogin: row.accountLogin };
}

class FakeQueue implements RunQueue {
  readonly added: Array<{ name: string; data: RunJobData; jobId: string | undefined }> = [];
  readonly removed: string[] = [];

  async add(
    name: string,
    data: RunJobData,
    opts?: { jobId?: string | undefined },
  ): Promise<{ id?: string | undefined }> {
    this.added.push({ name, data, jobId: opts?.jobId });
    return { id: opts?.jobId ?? "job-1" };
  }

  async getJob(jobId: string): Promise<{ remove(): Promise<unknown> } | undefined> {
    return {
      remove: async () => {
        this.removed.push(jobId);
      },
    };
  }
}

class FakeCanceller implements RunCanceller {
  readonly cancelled: string[] = [];
  async cancel(runId: string): Promise<void> {
    this.cancelled.push(runId);
  }
}

class FakeLogBus implements LogBus {
  readonly handlers = new Map<string, Set<(e: LogEvent) => void>>();
  readonly stored = new Map<string, LogEvent[]>();
  historyCalls: Array<{ runId: string; limit?: number | undefined }> = [];
  historyError: Error | null = null;

  async publish(event: LogEvent): Promise<void> {
    const list = this.stored.get(event.runId) ?? [];
    list.push(event);
    this.stored.set(event.runId, list);
    for (const handler of this.handlers.get(event.runId) ?? []) handler(event);
  }

  subscribe(runId: string, handler: (e: LogEvent) => void): () => void {
    const set = this.handlers.get(runId) ?? new Set<(e: LogEvent) => void>();
    set.add(handler);
    this.handlers.set(runId, set);
    return () => {
      set.delete(handler);
    };
  }

  async history(runId: string, limit?: number): Promise<LogEvent[]> {
    this.historyCalls.push({ runId, limit });
    if (this.historyError !== null) throw this.historyError;
    return [...(this.stored.get(runId) ?? [])];
  }
}

class FakeStatusBus implements RunStatusBus {
  readonly published: RunRecord[] = [];
  readonly handlers = new Map<string, Set<(r: RunRecord) => void>>();

  async publishStatus(record: RunRecord): Promise<void> {
    this.published.push(record);
    for (const handler of this.handlers.get(record.id) ?? []) handler(record);
  }

  subscribeStatus(runId: string, handler: (r: RunRecord) => void): () => void {
    const set = this.handlers.get(runId) ?? new Set<(r: RunRecord) => void>();
    set.add(handler);
    this.handlers.set(runId, set);
    return () => {
      set.delete(handler);
    };
  }
}

interface Harness {
  readonly base: string;
  readonly runs: FakeRunStore;
  readonly queue: FakeQueue;
  readonly canceller: FakeCanceller;
  readonly bus: FakeLogBus;
  readonly statusBus: FakeStatusBus;
  close(): Promise<void>;
}

async function startApp(seed?: (runs: FakeRunStore) => void): Promise<Harness> {
  const runs = new FakeRunStore();
  seed?.(runs);
  const queue = new FakeQueue();
  const canceller = new FakeCanceller();
  const bus = new FakeLogBus();

  const statusBus = new FakeStatusBus();
  const app = createApp({
    runs,
    installations: new FakeInstallationStore([
      { id: "inst-row-1", githubId: 4242, accountLogin: "acme", userId: "alice" },
      { id: "inst-row-2", githubId: 777, accountLogin: "bobcorp", userId: "bob" },
    ]),
    queue,
    canceller,
    logBus: bus,
    statusBus,
    auth: createDevAuthenticator(["alice", "bob"]),
    logger: silentLogger,
    webRoot: null, // the API tests serve no static files
  });

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    base: `http://127.0.0.1:${port}`,
    runs,
    queue,
    canceller,
    bus,
    statusBus,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function authed(token: string, init?: RequestInit): RequestInit {
  return {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(init?.headers as Record<string, string> | undefined),
    },
  };
}

// ---------------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------------

describe("REST /api/runs", () => {
  it("refuses an unauthenticated request", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/api/runs`);
      assert.equal(res.status, 401);
      const body = (await res.json()) as { error: { code: string; requestId: string } };
      assert.equal(body.error.code, "unauthorized");
      assert.ok(body.error.requestId.length > 0);
      assert.equal(res.headers.get("x-request-id"), body.error.requestId);
    } finally {
      await h.close();
    }
  });

  it("refuses an unknown bearer token", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/api/runs`, authed("mallory"));
      assert.equal(res.status, 401);
    } finally {
      await h.close();
    }
  });

  it("creates a run, enqueues it under the run id, and returns the record", async () => {
    const h = await startApp();
    try {
      const res = await fetch(
        `${h.base}/api/runs`,
        authed("alice", {
          method: "POST",
          body: JSON.stringify({
            installationId: 4242,
            repoFullName: "acme/widgets",
            baseBranch: "main",
            task: "add a readme",
          }),
        }),
      );
      assert.equal(res.status, 201);
      const body = (await res.json()) as { run: { id: string; status: RunStatus; request: unknown } };
      assert.equal(body.run.status, "queued");
      assert.deepEqual(body.run.request, {
        userId: "alice",
        installationId: 4242, // the GitHub id, not our row id
        repoFullName: "acme/widgets",
        baseBranch: "main",
        task: "add a readme",
      });
      assert.equal(h.runs.created[0]?.installationId, "inst-row-1");
      assert.equal(h.queue.added.length, 1);
      assert.equal(h.queue.added[0]?.jobId, body.run.id);
      assert.equal(h.queue.added[0]?.data.runId, body.run.id);
    } finally {
      await h.close();
    }
  });

  it("rejects an invalid body with field details and no enqueue", async () => {
    const h = await startApp();
    try {
      const res = await fetch(
        `${h.base}/api/runs`,
        authed("alice", {
          method: "POST",
          body: JSON.stringify({ installationId: 4242, repoFullName: "not-a-repo", baseBranch: "main", task: "" }),
        }),
      );
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: { code: string; details: unknown[] } };
      assert.equal(body.error.code, "bad_request");
      assert.ok(Array.isArray(body.error.details) && body.error.details.length >= 2);
      assert.equal(h.queue.added.length, 0);
    } finally {
      await h.close();
    }
  });

  it("will not run against another user's installation", async () => {
    const h = await startApp();
    try {
      const res = await fetch(
        `${h.base}/api/runs`,
        authed("alice", {
          method: "POST",
          body: JSON.stringify({
            installationId: 777, // bob's
            repoFullName: "acme/widgets",
            baseBranch: "main",
            task: "sneak",
          }),
        }),
      );
      assert.equal(res.status, 404);
      assert.equal(h.queue.added.length, 0);
    } finally {
      await h.close();
    }
  });

  it("lists only the caller's runs and paginates", async () => {
    const h = await startApp((runs) => {
      for (const id of ["r3", "r2", "r1"]) runs.rows.push(makeRow({ id, userId: "alice" }));
      runs.rows.push(makeRow({ id: "b1", userId: "bob" }));
    });
    try {
      const first = await fetch(`${h.base}/api/runs?limit=2`, authed("alice"));
      const page1 = (await first.json()) as { runs: Array<{ id: string }>; nextCursor: string | null };
      assert.deepEqual(
        page1.runs.map((r) => r.id),
        ["r3", "r2"],
      );
      assert.equal(page1.nextCursor, "r2");

      const second = await fetch(`${h.base}/api/runs?limit=2&cursor=r2`, authed("alice"));
      const page2 = (await second.json()) as { runs: Array<{ id: string }>; nextCursor: string | null };
      assert.deepEqual(
        page2.runs.map((r) => r.id),
        ["r1"],
      );
      assert.equal(page2.nextCursor, null);

      const bobs = await fetch(`${h.base}/api/runs`, authed("bob"));
      const bobPage = (await bobs.json()) as { runs: Array<{ id: string }> };
      assert.deepEqual(
        bobPage.runs.map((r) => r.id),
        ["b1"],
      );
    } finally {
      await h.close();
    }
  });

  it("rejects an out-of-range limit", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/api/runs?limit=5000`, authed("alice"));
      assert.equal(res.status, 400);
    } finally {
      await h.close();
    }
  });

  it("returns one run, and 404s another user's run rather than confirming it", async () => {
    const h = await startApp((runs) => {
      runs.rows.push(makeRow({ id: "r1", userId: "alice" }));
    });
    try {
      const mine = await fetch(`${h.base}/api/runs/r1`, authed("alice"));
      assert.equal(mine.status, 200);

      const theirs = await fetch(`${h.base}/api/runs/r1`, authed("bob"));
      assert.equal(theirs.status, 404);
      const body = (await theirs.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, "not_found");
      assert.equal(body.error.message, "Run not found.");
    } finally {
      await h.close();
    }
  });

  it("cancels a live run: row first, then the worker signal", async () => {
    const h = await startApp((runs) => {
      runs.rows.push(makeRow({ id: "r1", userId: "alice", status: "running" }));
    });
    try {
      const res = await fetch(`${h.base}/api/runs/r1/cancel`, authed("alice", { method: "POST" }));
      assert.equal(res.status, 200);
      const body = (await res.json()) as { run: { status: RunStatus } };
      assert.equal(body.run.status, "cancelled");
      assert.deepEqual(h.canceller.cancelled, ["r1"]);
      assert.equal(h.runs.rows.find((r) => r.id === "r1")?.status, "cancelled");
      // Watching browsers hear about it immediately, not at the next poll.
      assert.deepEqual(
        h.statusBus.published.map((r) => [r.id, r.status]),
        [["r1", "cancelled"]],
      );
    } finally {
      await h.close();
    }
  });

  it("refuses to cancel a finished run and sends no signal", async () => {
    const h = await startApp((runs) => {
      runs.rows.push(makeRow({ id: "r1", userId: "alice", status: "succeeded" }));
    });
    try {
      const res = await fetch(`${h.base}/api/runs/r1/cancel`, authed("alice", { method: "POST" }));
      assert.equal(res.status, 409);
      assert.deepEqual(h.canceller.cancelled, []);
    } finally {
      await h.close();
    }
  });

  it("will not let one user cancel another's run", async () => {
    const h = await startApp((runs) => {
      runs.rows.push(makeRow({ id: "r1", userId: "alice", status: "running" }));
    });
    try {
      const res = await fetch(`${h.base}/api/runs/r1/cancel`, authed("bob", { method: "POST" }));
      assert.equal(res.status, 404);
      assert.deepEqual(h.canceller.cancelled, []);
      assert.equal(h.runs.rows.find((r) => r.id === "r1")?.status, "running");
    } finally {
      await h.close();
    }
  });

  it("replays log history for the owner only", async () => {
    const h = await startApp((runs) => {
      runs.rows.push(makeRow({ id: "r1", userId: "alice" }));
    });
    try {
      await h.bus.publish({ runId: "r1", ts: 1, level: "info", source: "agent", message: "hello" });

      const res = await fetch(`${h.base}/api/runs/r1/logs?limit=10`, authed("alice"));
      assert.equal(res.status, 200);
      const body = (await res.json()) as { logs: LogEvent[] };
      assert.deepEqual(
        body.logs.map((l) => l.message),
        ["hello"],
      );
      assert.deepEqual(h.bus.historyCalls, [{ runId: "r1", limit: 10 }]);

      const theirs = await fetch(`${h.base}/api/runs/r1/logs`, authed("bob"));
      assert.equal(theirs.status, 404);
      assert.equal(h.bus.historyCalls.length, 1); // never reached the bus
    } finally {
      await h.close();
    }
  });
});

describe("GET /api/installations", () => {
  it("lists only the caller's installations", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/api/installations`, authed("alice"));
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        installations: Array<{ id: string; githubId: number; accountLogin: string }>;
      };
      assert.deepEqual(body.installations, [
        { id: "inst-row-1", githubId: 4242, accountLogin: "acme" },
      ]);
    } finally {
      await h.close();
    }
  });

  it("is closed to anonymous callers", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/api/installations`);
      assert.equal(res.status, 401);
    } finally {
      await h.close();
    }
  });
});

// ---------------------------------------------------------------------------
// GitHub webhook
// ---------------------------------------------------------------------------

const WEBHOOK_SECRET = "a-webhook-secret";

class FakeInstallationWebhookStore implements InstallationWebhookStore {
  readonly rows = new Map<number, string>();
  readonly writes: Array<{ op: "upsert" | "remove"; githubId: number }> = [];

  async upsertInstallation(input: { githubId: number; accountLogin: string }): Promise<void> {
    this.writes.push({ op: "upsert", githubId: input.githubId });
    this.rows.set(input.githubId, input.accountLogin);
  }

  async removeInstallation(githubId: number): Promise<void> {
    this.writes.push({ op: "remove", githubId });
    this.rows.delete(githubId);
  }
}

interface WebhookHarness {
  readonly base: string;
  readonly store: FakeInstallationWebhookStore;
  close(): Promise<void>;
}

async function startWebhookApp(): Promise<WebhookHarness> {
  const store = new FakeInstallationWebhookStore();
  const app = createApp({
    runs: new FakeRunStore(),
    installations: new FakeInstallationStore([]),
    queue: new FakeQueue(),
    canceller: new FakeCanceller(),
    logBus: new FakeLogBus(),
    githubWebhooks: { secret: WEBHOOK_SECRET, installations: store },
    auth: createDevAuthenticator(["alice"]),
    logger: silentLogger,
    webRoot: null,
  });

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    base: `http://127.0.0.1:${port}`,
    store,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Deliberately NOT produced by JSON.stringify of an object literal: the odd
 * whitespace is what proves the HMAC is taken over the bytes on the wire and
 * not over a re-serialisation of the parsed body.
 */
const CREATED_DELIVERY =
  '{ "action": "created",\n  "installation": { "id": 4242, ' +
  '"account": { "login": "acme" }, "repository_selection": "all" },\n' +
  '  "repositories": [ { "full_name": "acme/widgets" } ],\n' +
  '  "sender": { "login": "octocat" } }';

const DELETED_DELIVERY =
  '{ "action": "deleted",\n  "installation": { "id": 4242, ' +
  '"account": { "login": "acme" } },\n  "sender": { "login": "octocat" } }';

function delivery(body: string, event: string, signature?: string): RequestInit {
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": "delivery-1",
      "x-hub-signature-256": signature ?? signPayload(WEBHOOK_SECRET, body),
    },
  };
}

describe("POST /api/github/webhook", () => {
  it("accepts a correctly signed installation.created with no bearer token", async () => {
    const h = await startWebhookApp();
    try {
      const res = await fetch(
        `${h.base}/api/github/webhook`,
        delivery(CREATED_DELIVERY, "installation"),
      );
      assert.equal(res.status, 202);
      const body = (await res.json()) as { ok: boolean; handled: string };
      assert.deepEqual(body, { ok: true, handled: "installation.created" });
      assert.equal(h.store.rows.get(4242), "acme");
    } finally {
      await h.close();
    }
  });

  it("rejects a bad signature with 401 and writes nothing", async () => {
    const h = await startWebhookApp();
    try {
      const good = signPayload(WEBHOOK_SECRET, CREATED_DELIVERY);
      for (const bad of [
        // One flipped hex digit, chosen so it is never the digit already there.
        `${good.slice(0, -1)}${good.endsWith("0") ? "1" : "0"}`,
        signPayload("the-wrong-secret", CREATED_DELIVERY),
        "sha256=short",
        undefined,
      ]) {
        const init =
          bad === undefined
            ? {
                method: "POST",
                body: CREATED_DELIVERY,
                headers: { "content-type": "application/json", "x-github-event": "installation" },
              }
            : delivery(CREATED_DELIVERY, "installation", bad);
        const res = await fetch(`${h.base}/api/github/webhook`, init);
        assert.equal(res.status, 401, `signature ${String(bad)} was accepted`);
      }
      assert.deepEqual(h.store.writes, []);
      assert.equal(h.store.rows.size, 0);
    } finally {
      await h.close();
    }
  });

  it("rejects a body whose bytes changed after signing", async () => {
    const h = await startWebhookApp();
    try {
      // Same JSON, re-serialised: this is exactly what a global JSON parser in
      // front of this route would hand the HMAC, and it must not verify.
      const reserialised = JSON.stringify(JSON.parse(CREATED_DELIVERY));
      assert.notEqual(reserialised, CREATED_DELIVERY);
      const res = await fetch(`${h.base}/api/github/webhook`, {
        method: "POST",
        body: reserialised,
        headers: {
          "content-type": "application/json",
          "x-github-event": "installation",
          "x-hub-signature-256": signPayload(WEBHOOK_SECRET, CREATED_DELIVERY),
        },
      });
      assert.equal(res.status, 401);
      assert.equal(h.store.rows.size, 0);
    } finally {
      await h.close();
    }
  });

  it("is idempotent when GitHub replays a delivery", async () => {
    const h = await startWebhookApp();
    try {
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(
          `${h.base}/api/github/webhook`,
          delivery(CREATED_DELIVERY, "installation"),
        );
        assert.equal(res.status, 202);
      }
      assert.equal(h.store.rows.size, 1);
      assert.equal(h.store.rows.get(4242), "acme");
      assert.deepEqual(
        h.store.writes.map((w) => w.op),
        ["upsert", "upsert", "upsert"],
      );
    } finally {
      await h.close();
    }
  });

  it("removes the row on installation.deleted, and tolerates a replay", async () => {
    const h = await startWebhookApp();
    try {
      await fetch(`${h.base}/api/github/webhook`, delivery(CREATED_DELIVERY, "installation"));
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(
          `${h.base}/api/github/webhook`,
          delivery(DELETED_DELIVERY, "installation"),
        );
        assert.equal(res.status, 202);
        assert.deepEqual(await res.json(), { ok: true, handled: "installation.deleted" });
      }
      assert.equal(h.store.rows.size, 0);
    } finally {
      await h.close();
    }
  });

  it("acknowledges a signed event it does not act on, without writing", async () => {
    const h = await startWebhookApp();
    try {
      const body = '{ "action": "opened" }';
      const res = await fetch(`${h.base}/api/github/webhook`, delivery(body, "pull_request"));
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { ok: true, handled: "ignored" });
      assert.deepEqual(h.store.writes, []);
    } finally {
      await h.close();
    }
  });

  it("is not mounted when no webhook config is supplied", async () => {
    const h = await startApp();
    try {
      const res = await fetch(
        `${h.base}/api/github/webhook`,
        delivery(CREATED_DELIVERY, "installation"),
      );
      assert.equal(res.status, 404);
    } finally {
      await h.close();
    }
  });
});

describe("error handling", () => {
  it("turns an unexpected failure into a generic 500 with no leakage", async () => {
    const h = await startApp();
    try {
      h.runs.failWith = new Error("postgres://user:hunter2@db/prod exploded");
      const res = await fetch(
        `${h.base}/api/runs`,
        authed("alice", {
          method: "POST",
          body: JSON.stringify({
            installationId: 4242,
            repoFullName: "acme/widgets",
            baseBranch: "main",
            task: "boom",
          }),
        }),
      );
      assert.equal(res.status, 500);
      const raw = await res.text();
      assert.ok(!raw.includes("hunter2"), "no credentials in the response");
      assert.ok(!raw.includes("at "), "no stack frames in the response");
      assert.ok(!raw.toLowerCase().includes("postgres"));
      const body = JSON.parse(raw) as { error: { code: string; message: string; requestId: string } };
      assert.equal(body.error.code, "internal");
      assert.equal(body.error.message, "Internal server error.");
      assert.ok(body.error.requestId.length > 0);
    } finally {
      await h.close();
    }
  });

  it("rejects an oversized body with 413, not a crash", async () => {
    const h = await startApp();
    try {
      const res = await fetch(
        `${h.base}/api/runs`,
        authed("alice", { method: "POST", body: JSON.stringify({ task: "x".repeat(400_000) }) }),
      );
      assert.equal(res.status, 413);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "payload_too_large");
    } finally {
      await h.close();
    }
  });

  it("rejects malformed JSON with 400", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/api/runs`, authed("alice", { method: "POST", body: "{nope" }));
      assert.equal(res.status, 400);
    } finally {
      await h.close();
    }
  });

  it("404s an unknown endpoint in the same shape", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/api/nope`, authed("alice"));
      assert.equal(res.status, 404);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "not_found");
    } finally {
      await h.close();
    }
  });

  it("sets security headers and keeps /health open", async () => {
    const h = await startApp();
    try {
      const res = await fetch(`${h.base}/health`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-powered-by"), null);
    } finally {
      await h.close();
    }
  });
});

// ---------------------------------------------------------------------------
// socket.io
// ---------------------------------------------------------------------------

class FakeSocket implements SocketLike {
  readonly id = "sock-1";
  readonly emitted: Array<{ event: string; payload: unknown }> = [];
  readonly joined: string[] = [];
  readonly left: string[] = [];
  readonly handshake: {
    auth?: Record<string, unknown> | undefined;
    headers: Record<string, string | string[] | undefined>;
  };
  readonly #handlers = new Map<string, Array<(...args: any[]) => void>>();

  constructor(token?: string) {
    this.handshake = { auth: token === undefined ? {} : { token }, headers: {} };
  }

  join(room: string): unknown {
    this.joined.push(room);
    return undefined;
  }
  leave(room: string): unknown {
    this.left.push(room);
    return undefined;
  }
  emit(event: string, payload: unknown): unknown {
    this.emitted.push({ event, payload });
    return true;
  }
  on(event: string, listener: (...args: any[]) => void): unknown {
    const list = this.#handlers.get(event) ?? [];
    list.push(listener);
    this.#handlers.set(event, list);
    return this;
  }
  disconnect(): unknown {
    return this;
  }

  fire(event: string, payload?: unknown): void {
    for (const listener of this.#handlers.get(event) ?? []) listener(payload);
  }

  of(event: string): unknown[] {
    return this.emitted.filter((e) => e.event === event).map((e) => e.payload);
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function socketHarness(): {
  deps: SocketDeps;
  runs: FakeRunStore;
  bus: FakeLogBus;
  statusBus: FakeStatusBus;
} {
  const runs = new FakeRunStore();
  runs.rows.push(makeRow({ id: "alice-run", userId: "alice" }));
  runs.rows.push(makeRow({ id: "bob-run", userId: "bob" }));
  const bus = new FakeLogBus();
  const statusBus = new FakeStatusBus();
  return {
    runs,
    bus,
    statusBus,
    deps: {
      runs,
      logBus: bus,
      statusBus,
      auth: createDevAuthenticator(["alice", "bob"]),
      logger: silentLogger,
    },
  };
}

describe("socket log streaming", () => {
  it("refuses to join another user's run", async () => {
    const { deps, bus } = socketHarness();
    const socket = new FakeSocket("alice");
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { runId: "bob-run" });
    await flush();

    assert.deepEqual(socket.joined, [], "must not join the room");
    assert.equal(bus.handlers.get("bob-run")?.size ?? 0, 0, "must not subscribe to the bus");
    assert.equal(bus.historyCalls.length, 0, "must not read another user's history");
    assert.deepEqual(socket.of("stream_error"), [
      { code: "forbidden", message: "Run not found.", runId: "bob-run" },
    ]);

    // And no live line leaks to this socket afterwards.
    await bus.publish({ runId: "bob-run", ts: 1, level: "info", source: "agent", message: "secret" });
    assert.deepEqual(socket.of("log"), []);
  });

  it("refuses a connection with no token", async () => {
    const { deps, bus } = socketHarness();
    const socket = new FakeSocket();
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { runId: "alice-run" });
    await flush();

    assert.deepEqual(socket.joined, []);
    assert.equal(bus.historyCalls.length, 0);
    assert.equal((socket.of("stream_error")[0] as { code: string }).code, "unauthorized");
  });

  it("refuses an unknown token", async () => {
    const { deps } = socketHarness();
    const socket = new FakeSocket("mallory");
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { runId: "alice-run" });
    await flush();

    assert.deepEqual(socket.joined, []);
    assert.equal((socket.of("stream_error")[0] as { code: string }).code, "unauthorized");
  });

  it("streams live lines to the owner and replays no history", async () => {
    const { deps, bus } = socketHarness();
    await bus.publish({ runId: "alice-run", ts: 10, level: "info", source: "agent", message: "old" });
    const socket = new FakeSocket("alice");
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { runId: "alice-run" });
    await flush();

    assert.deepEqual(socket.joined, [roomFor("alice-run")]);
    assert.deepEqual(socket.of("subscribed"), [{ runId: "alice-run" }]);
    // The client backfills over REST; replaying here would double old lines
    // on every reconnect.
    assert.deepEqual(socket.of("log"), []);
    assert.equal(bus.historyCalls.length, 0);

    await bus.publish({ runId: "alice-run", ts: 20, level: "info", source: "agent", message: "live" });
    assert.deepEqual(
      socket.of("log").map((e) => (e as LogEvent).message),
      ["live"],
    );
  });

  it("pushes status transitions to the owner", async () => {
    const { deps, statusBus } = socketHarness();
    const socket = new FakeSocket("alice");
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { runId: "alice-run" });
    await flush();

    const record: RunRecord = {
      id: "alice-run",
      status: "succeeded",
      request: {
        userId: "alice",
        installationId: 4242,
        repoFullName: "acme/widgets",
        baseBranch: "main",
        task: "t",
      },
      sandboxId: null,
      branch: "agent/alice-run",
      pullRequestUrl: "https://github.com/acme/widgets/pull/7",
      error: null,
      createdAt: new Date(0),
      finishedAt: new Date(1),
    };
    await statusBus.publishStatus(record);

    assert.deepEqual(socket.of("status"), [{ run: record }]);
  });

  it("sends another user's status transitions nowhere", async () => {
    const { deps, statusBus } = socketHarness();
    const socket = new FakeSocket("alice");
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { runId: "bob-run" });
    await flush();
    await statusBus.publishStatus({
      id: "bob-run",
      status: "succeeded",
      request: {
        userId: "bob",
        installationId: 777,
        repoFullName: "bobcorp/secret",
        baseBranch: "main",
        task: "t",
      },
      sandboxId: null,
      branch: null,
      pullRequestUrl: null,
      error: null,
      createdAt: new Date(0),
      finishedAt: new Date(1),
    });

    assert.deepEqual(socket.of("status"), []);
  });

  it("releases both bus subscriptions on unsubscribe and on disconnect", async () => {
    const { deps, bus, statusBus } = socketHarness();
    const socket = new FakeSocket("alice");
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { runId: "alice-run" });
    await flush();
    assert.equal(bus.handlers.get("alice-run")?.size, 1);

    assert.equal(statusBus.handlers.get("alice-run")?.size, 1);

    socket.fire("unsubscribe", { runId: "alice-run" });
    assert.equal(bus.handlers.get("alice-run")?.size, 0);
    assert.equal(statusBus.handlers.get("alice-run")?.size, 0);
    assert.deepEqual(socket.left, [roomFor("alice-run")]);

    socket.fire("subscribe", { runId: "alice-run" });
    await flush();
    assert.equal(bus.handlers.get("alice-run")?.size, 1);
    socket.fire("disconnect");
    assert.equal(bus.handlers.get("alice-run")?.size, 0);
  });

  it("rejects a malformed subscribe payload", async () => {
    const { deps } = socketHarness();
    const socket = new FakeSocket("alice");
    createConnectionHandler(deps)(socket);

    socket.fire("subscribe", { nope: true });
    await flush();

    assert.equal((socket.of("stream_error")[0] as { code: string }).code, "bad_request");
    assert.deepEqual(socket.joined, []);
  });
});
