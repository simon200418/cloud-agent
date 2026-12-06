/**
 * The worker composition root.
 *
 * What can honestly be tested here is the wiring, not the boot: there is no
 * Redis, no Docker daemon and no Postgres in this process. So the file under
 * test is split so that everything except `main()` takes its collaborators as
 * arguments, and these tests check the three things that were actually broken:
 *
 *   1. The module imports. It used to resolve its dependencies by name through
 *      dynamic imports, and two of the names did not exist — a failure that
 *      only appeared at `npm run worker`. Static imports move that to tsc, and
 *      this import is the runtime half of the same check.
 *   2. The object handed to `runPipeline` is a real `PipelineDeps`: every
 *      collaborator present, with the methods the pipeline calls on it.
 *   3. The configured sandbox limits reach the pipeline config, which is what
 *      the pipeline passes to `SandboxProvider.create()`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseConfig, type Config } from "../src/config.js";
import { statusChannelFor, channelFor } from "../src/logbus/index.js";
import type { GitHubService, RunRecord, Sandbox, SandboxProvider, SandboxSpec } from "../src/types.js";
import {
  createIsRunActive,
  createPrismaPipelineStore,
  createRunWorker,
  createWorkerDeps,
  pipelineConfigFrom,
  publishOnlySubscriber,
  type PrismaPipelineClient,
} from "../src/worker/index.js";
import { DEFAULT_LIMITS } from "../src/worker/pipeline.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const PEM_BODY = "MIIEowIBAAKCAQEAuZ3k1a2b3c4d5e6f7g8h9i0jKLMNOPqrstuvwxyz0123456789";
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`;

function config(overrides: Record<string, string> = {}): Config {
  return parseConfig({
    DATABASE_URL: "postgresql://agent:pw@localhost:5432/cloud_agent",
    REDIS_URL: "redis://localhost:6379",
    GITHUB_APP_ID: "1234567",
    GITHUB_PRIVATE_KEY: PEM,
    GITHUB_WEBHOOK_SECRET: "a-webhook-secret",
    ANTHROPIC_API_KEY: "sk-ant-test-key",
    ...overrides,
  });
}

interface Call {
  readonly op: string;
  readonly args: Record<string, unknown>;
}

/** Records every delegate call; answers findUnique from `statuses`. */
class FakePrisma {
  readonly calls: Call[] = [];
  readonly statuses = new Map<string, string>();
  readonly logLines: Record<string, unknown>[] = [];

  readonly run = {
    findUnique: async (args: unknown): Promise<unknown> => {
      const where = (args as { where: { id: string } }).where;
      this.calls.push({ op: "run.findUnique", args: args as Record<string, unknown> });
      const status = this.statuses.get(where.id);
      return status === undefined ? null : { status };
    },
    findMany: async (args: unknown): Promise<unknown> => {
      this.calls.push({ op: "run.findMany", args: args as Record<string, unknown> });
      return [];
    },
    update: async (args: unknown): Promise<unknown> => {
      this.calls.push({ op: "run.update", args: args as Record<string, unknown> });
      return {};
    },
  };

  readonly sandbox = {
    upsert: async (args: unknown): Promise<unknown> => {
      this.calls.push({ op: "sandbox.upsert", args: args as Record<string, unknown> });
      return {};
    },
    updateMany: async (args: unknown): Promise<unknown> => {
      this.calls.push({ op: "sandbox.updateMany", args: args as Record<string, unknown> });
      return { count: 1 };
    },
  };

  readonly logLine = {
    create: async (args: unknown): Promise<unknown> => {
      this.logLines.push((args as { data: Record<string, unknown> }).data);
      return {};
    },
    findMany: async (): Promise<
      readonly { runId: string; ts: Date; level: string; source: string; message: string }[]
    > => [],
  };

  only(op: string): Record<string, unknown> {
    const matches = this.calls.filter((call) => call.op === op);
    assert.equal(matches.length, 1, `expected exactly one ${op}, got ${matches.length}`);
    const first = matches[0];
    assert.ok(first !== undefined);
    return first.args;
  }
}

class FakePublisher {
  readonly published: Array<{ channel: string; message: string }> = [];
  async publish(channel: string, message: string): Promise<number> {
    this.published.push({ channel, message });
    return 1;
  }
}

const fakeProvider: SandboxProvider = {
  name: "docker",
  async create(_spec: SandboxSpec): Promise<Sandbox> {
    throw new Error("not used");
  },
  async reapOrphans(): Promise<number> {
    return 0;
  },
};

const fakeGitHub: GitHubService = {
  async installationToken(): Promise<string> {
    throw new Error("not used");
  },
  async prepareCheckout(): Promise<never> {
    throw new Error("not used");
  },
  async openPullRequest(): Promise<never> {
    throw new Error("not used");
  },
};

function deps(cfg: Config = config(), prisma = new FakePrisma(), publisher = new FakePublisher()) {
  return {
    prisma,
    publisher,
    pipeline: createWorkerDeps({
      config: cfg,
      prisma,
      publisher,
      sandboxes: fakeProvider,
      github: fakeGitHub,
    }),
  };
}

const RECORD: RunRecord = {
  id: "run-1",
  status: "running",
  request: {
    userId: "user-1",
    installationId: 42,
    repoFullName: "acme/widgets",
    baseBranch: "main",
    task: "do the thing",
  },
  sandboxId: "container-1",
  branch: "cloud-agent/run-1",
  pullRequestUrl: null,
  error: null,
  createdAt: new Date(0),
  finishedAt: null,
};

// ---------------------------------------------------------------------------

describe("worker composition root — module surface", () => {
  it("imports without touching Redis, Docker or the database", () => {
    // The import at the top of this file is the assertion. If the module
    // constructed anything at module scope, or named an export a sibling does
    // not have, this file would not have loaded.
    assert.equal(typeof createWorkerDeps, "function");
    assert.equal(typeof createRunWorker, "function");
    assert.equal(typeof pipelineConfigFrom, "function");
    assert.equal(typeof createPrismaPipelineStore, "function");
  });
});

describe("pipelineConfigFrom", () => {
  it("threads every configured sandbox limit into the pipeline config", () => {
    const cfg = config({
      SANDBOX_CPUS: "1.5",
      SANDBOX_MEMORY_MB: "8192",
      SANDBOX_MAX_LIFETIME_SEC: "1800",
      SANDBOX_IDLE_TIMEOUT_SEC: "120",
      SANDBOX_IMAGE: "my-registry/sandbox:v3",
    });
    const pipeline = pipelineConfigFrom(cfg);

    assert.equal(pipeline.limits.cpus, 1.5);
    assert.equal(pipeline.limits.memoryMb, 8192);
    assert.equal(pipeline.limits.maxLifetimeSec, 1800);
    assert.equal(pipeline.limits.idleTimeoutSec, 120);
    assert.equal(pipeline.image, "my-registry/sandbox:v3");
  });

  it("keeps the pipeline default for diskMb, which has no environment variable", () => {
    assert.equal(pipelineConfigFrom(config()).limits.diskMb, DEFAULT_LIMITS.diskMb);
  });

  it("puts exactly one secret in the sandbox environment", () => {
    const pipeline = pipelineConfigFrom(config());
    assert.deepEqual(Object.keys(pipeline.env), ["ANTHROPIC_API_KEY"]);
    assert.equal(pipeline.env["ANTHROPIC_API_KEY"], "sk-ant-test-key");
  });

  it("falls back to the configured defaults when nothing is set", () => {
    const cfg = config();
    const pipeline = pipelineConfigFrom(cfg);
    assert.equal(pipeline.limits.cpus, cfg.sandbox.cpus);
    assert.equal(pipeline.limits.memoryMb, cfg.sandbox.memoryMb);
  });
});

describe("createWorkerDeps", () => {
  it("produces a PipelineDeps with every collaborator the pipeline calls", () => {
    const { pipeline } = deps();

    assert.equal(typeof pipeline.sandboxes.create, "function");
    assert.equal(typeof pipeline.sandboxes.reapOrphans, "function");
    assert.equal(typeof pipeline.github.prepareCheckout, "function");
    assert.equal(typeof pipeline.github.openPullRequest, "function");
    assert.equal(typeof pipeline.logs.publish, "function");
    assert.equal(typeof pipeline.logs.subscribe, "function");
    assert.equal(typeof pipeline.logs.history, "function");
    assert.equal(typeof pipeline.store.updateRun, "function");
    assert.equal(typeof pipeline.store.isCancelled, "function");
    assert.equal(typeof pipeline.store.recordSandboxDisposed, "function");
  });

  it("gives the pipeline a status bus, so transitions reach the browser", async () => {
    const { pipeline, publisher } = deps();
    assert.notEqual(pipeline.statusBus, undefined);

    await pipeline.statusBus?.publishStatus(RECORD);
    const sent = publisher.published[0];
    assert.ok(sent !== undefined, "expected a status publish");
    assert.equal(sent.channel, statusChannelFor("run-1"));
    assert.equal((JSON.parse(sent.message) as RunRecord).status, "running");
  });

  it("publishes log events and persists them in the same call", async () => {
    const { pipeline, publisher, prisma } = deps();
    await pipeline.logs.publish({
      runId: "run-1",
      ts: 1_700_000_000_000,
      level: "info",
      source: "system",
      message: "hello",
    });

    const sent = publisher.published[0];
    assert.ok(sent !== undefined);
    assert.equal(sent.channel, channelFor("run-1"));
    assert.equal(prisma.logLines.length, 1);
    assert.equal(prisma.logLines[0]?.["message"], "hello");
  });

  it("carries the configured limits all the way into the deps", () => {
    const { pipeline } = deps(config({ SANDBOX_MEMORY_MB: "16384" }));
    assert.equal(pipeline.config.limits.memoryMb, 16384);
  });
});

describe("publishOnlySubscriber", () => {
  it("accepts the message listener both buses install", () => {
    assert.doesNotThrow(() => {
      publishOnlySubscriber().on("message", () => undefined);
    });
  });

  it("refuses to subscribe, loudly, rather than dropping events silently", async () => {
    await assert.rejects(
      () => Promise.resolve(publishOnlySubscriber().subscribe("logs:run:1")),
      /publish-only/,
    );
  });
});

describe("createPrismaPipelineStore", () => {
  it("maps a run patch onto the Run row", async () => {
    const prisma = new FakePrisma();
    const store = createPrismaPipelineStore(prisma, { provider: "docker", image: "img:1" });
    const finishedAt = new Date(1_700_000_000_000);

    await store.updateRun("run-1", {
      status: "succeeded",
      headBranch: "cloud-agent/run-1",
      pullRequestUrl: "https://github.com/acme/widgets/pull/7",
      error: null,
      finishedAt,
      inputTokens: 11,
      outputTokens: 22,
    });

    assert.deepEqual(prisma.only("run.update"), {
      where: { id: "run-1" },
      data: {
        status: "succeeded",
        headBranch: "cloud-agent/run-1",
        pullRequestUrl: "https://github.com/acme/widgets/pull/7",
        error: null,
        finishedAt,
        inputTokens: 11,
        outputTokens: 22,
      },
    });
  });

  it("writes the sandbox id to the Sandbox row, which is where the reaper looks", async () => {
    const prisma = new FakePrisma();
    const store = createPrismaPipelineStore(prisma, { provider: "docker", image: "img:1" });

    await store.updateRun("run-1", { sandboxId: "container-1" });

    const args = prisma.only("sandbox.upsert");
    assert.deepEqual(args["where"], { runId: "run-1" });
    assert.deepEqual(args["create"], {
      runId: "run-1",
      provider: "docker",
      externalId: "container-1",
      image: "img:1",
    });
    // A patch that only carries a sandbox id must not issue an empty update.
    assert.equal(prisma.calls.filter((call) => call.op === "run.update").length, 0);
  });

  it("stamps disposedAt when the sandbox is gone", async () => {
    const prisma = new FakePrisma();
    const store = createPrismaPipelineStore(prisma, { provider: "docker", image: "img:1" });

    await store.recordSandboxDisposed?.("run-1", "container-1");

    const args = prisma.only("sandbox.updateMany");
    assert.deepEqual(args["where"], { runId: "run-1", externalId: "container-1" });
    assert.ok((args["data"] as { disposedAt: Date }).disposedAt instanceof Date);
  });

  it("reports cancellation from the Run row, which is the authority", async () => {
    const prisma = new FakePrisma();
    const store = createPrismaPipelineStore(prisma, { provider: "docker", image: "img:1" });

    prisma.statuses.set("run-1", "running");
    assert.equal(await store.isCancelled("run-1"), false);

    prisma.statuses.set("run-1", "cancelled");
    assert.equal(await store.isCancelled("run-1"), true);
  });

  it("treats a vanished run as cancelled rather than running on", async () => {
    const prisma = new FakePrisma();
    const store = createPrismaPipelineStore(prisma, { provider: "docker", image: "img:1" });
    assert.equal(await store.isCancelled("gone"), true);
  });
});

describe("createIsRunActive", () => {
  it("protects containers whose run is still moving", async () => {
    const prisma = new FakePrisma();
    const isRunActive = createIsRunActive(prisma);

    for (const status of ["queued", "starting", "cloning", "running", "pushing"]) {
      prisma.statuses.set("run-1", status);
      assert.equal(await isRunActive("run-1"), true, `${status} should be active`);
    }
    for (const status of ["succeeded", "failed", "cancelled", "timed_out"]) {
      prisma.statuses.set("run-1", status);
      assert.equal(await isRunActive("run-1"), false, `${status} should be inactive`);
    }
  });

  it("treats an unknown run as inactive, so its leftovers are reaped", async () => {
    assert.equal(await createIsRunActive(new FakePrisma())("gone"), false);
  });
});
