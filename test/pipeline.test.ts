/**
 * Pipeline tests.
 *
 * No Docker, no network, no model, no database. Every dependency is a fake
 * injected through PipelineDeps, which is the whole reason the pipeline
 * takes its collaborators as arguments.
 *
 * The property under test above all others: the sandbox is disposed on
 * every exit path. There is a case below for each one.
 */

import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { beforeEach, describe, it } from "node:test";

import type {
  AgentRunResult,
  ExecOptions,
  ExecResult,
  GitHubService,
  LogEvent,
  NetworkPolicy,
  PullRequestResult,
  RepoCheckout,
  RunRecord,
  RunRequest,
  Sandbox,
  SandboxProvider,
  SandboxSpec,
} from "../src/types.js";
import type { RunStatusBus } from "../src/logbus/index.js";
import { CancelledError, parsePorcelain } from "../src/runner/index.js";
import {
  defaultPipelineConfig,
  detectTestCommand,
  pullRequestBody,
  pullRequestTitle,
  redact,
  runPipeline,
  withToken,
  type PipelineDeps,
  type PipelineRun,
  type RunPatch,
  type RunStore,
} from "../src/worker/pipeline.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const TOKEN = "ghs_SUPERSECRETINSTALLATIONTOKEN";

const OK: ExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };

type ExecHandler = (command: string, options?: ExecOptions) => ExecResult;

interface FakeSandboxOptions {
  readonly mutableNetwork?: boolean;
  readonly disposeThrows?: boolean;
  readonly exec?: ExecHandler;
  readonly files?: Record<string, string>;
}

class FakeSandbox implements Sandbox {
  readonly id = "sbx-1";
  readonly runId: string;
  readonly commands: string[] = [];
  readonly networkPolicies: NetworkPolicy[] = [];
  disposeCalls = 0;
  private readonly options: FakeSandboxOptions;
  private readonly files: Map<string, string>;

  constructor(runId: string, options: FakeSandboxOptions = {}) {
    this.runId = runId;
    this.options = options;
    this.files = new Map(Object.entries(options.files ?? {}));
    if (options.mutableNetwork === true) {
      // Attached conditionally so one fake can cover both branches of the
      // "provider supports setNetworkPolicy" check.
      (this as unknown as Record<string, unknown>)["setNetworkPolicy"] = async (
        policy: NetworkPolicy,
      ): Promise<void> => {
        this.networkPolicies.push(policy);
      };
    }
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    this.commands.push(command);
    return this.options.exec?.(command, options) ?? OK;
  }

  logs(): Readable {
    return Readable.from([]);
  }

  async writeFile(path: string, contents: string): Promise<void> {
    this.files.set(path, contents);
  }

  async readFile(path: string): Promise<string> {
    const found = this.files.get(path);
    if (found === undefined) throw new Error(`ENOENT: ${path}`);
    return found;
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    if (this.options.disposeThrows === true) {
      throw new Error("docker daemon unreachable");
    }
  }
}

class FakeProvider implements SandboxProvider {
  readonly name = "docker" as const;
  readonly created: SandboxSpec[] = [];
  last: FakeSandbox | null = null;

  constructor(
    private readonly options: FakeSandboxOptions = {},
    private readonly createError?: Error,
  ) {}

  async create(spec: SandboxSpec): Promise<Sandbox> {
    this.created.push(spec);
    if (this.createError !== undefined) throw this.createError;
    this.last = new FakeSandbox(spec.runId, this.options);
    return this.last;
  }

  async reapOrphans(): Promise<number> {
    return 0;
  }
}

class FakeGitHub implements GitHubService {
  readonly prs: Array<{ title: string; body: string }> = [];
  constructor(private readonly prError?: Error) {}

  async installationToken(): Promise<string> {
    return TOKEN;
  }

  async prepareCheckout(
    _installationId: number,
    repoFullName: string,
    baseBranch: string,
    runId: string,
  ): Promise<RepoCheckout> {
    return {
      cloneUrl: `https://github.com/${repoFullName}.git`,
      token: TOKEN,
      baseBranch,
      headBranch: `agent/${runId}`,
    };
  }

  async openPullRequest(
    _installationId: number,
    _repoFullName: string,
    _checkout: RepoCheckout,
    title: string,
    body: string,
  ): Promise<PullRequestResult> {
    if (this.prError !== undefined) throw this.prError;
    this.prs.push({ title, body });
    return { url: "https://github.com/acme/widgets/pull/7", number: 7 };
  }
}

class FakeLogBus {
  readonly events: LogEvent[] = [];
  async publish(event: LogEvent): Promise<void> {
    this.events.push(event);
  }
  subscribe(): () => void {
    return () => {};
  }
  async history(): Promise<LogEvent[]> {
    return this.events;
  }
  messages(): string {
    return this.events.map((event) => event.message).join("\n");
  }
}

class FakeStatusBus implements RunStatusBus {
  readonly published: RunRecord[] = [];
  throwOn: "every" | "none" = "none";

  async publishStatus(record: RunRecord): Promise<void> {
    this.published.push(record);
    if (this.throwOn === "every") throw new Error("redis is down");
  }

  subscribeStatus(): () => void {
    return () => {};
  }

  statuses(): string[] {
    return this.published.map((record) => record.status);
  }
}

class FakeStore implements RunStore {
  readonly patches: RunPatch[] = [];
  cancelled = false;
  /** Flip to cancelled after this many isCancelled() calls. */
  cancelAfter = Number.POSITIVE_INFINITY;
  private checks = 0;

  async updateRun(_runId: string, patch: RunPatch): Promise<void> {
    this.patches.push(patch);
  }

  async isCancelled(): Promise<boolean> {
    this.checks += 1;
    if (this.checks > this.cancelAfter) this.cancelled = true;
    return this.cancelled;
  }

  statuses(): string[] {
    return this.patches
      .map((patch) => patch.status)
      .filter((status): status is NonNullable<RunPatch["status"]> =>
        status !== undefined,
      );
  }

  final(): RunPatch {
    const last = this.patches[this.patches.length - 1];
    assert.ok(last !== undefined, "expected at least one run update");
    return last;
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const REQUEST: RunRequest = {
  userId: "user-1",
  installationId: 42,
  repoFullName: "acme/widgets",
  baseBranch: "main",
  task: "Add a healthcheck endpoint",
};

const RUN: PipelineRun = { id: "run-1", request: REQUEST };

const CHANGED: AgentRunResult = {
  changed: true,
  summary: "Added GET /healthz returning 200.",
  filesTouched: ["src/server.ts"],
  inputTokens: 1_200,
  outputTokens: 340,
};

const UNCHANGED: AgentRunResult = {
  changed: false,
  summary: "The endpoint already exists; nothing to do.",
  filesTouched: [],
  inputTokens: 500,
  outputTokens: 20,
};

interface HarnessOptions {
  readonly sandbox?: FakeSandboxOptions;
  readonly createError?: Error;
  readonly prError?: Error;
  readonly agent?: PipelineDeps["runAgent"];
  readonly config?: Parameters<typeof defaultPipelineConfig>[0];
  /** Attach a status bus; omitted means the pipeline runs without one. */
  readonly statusBus?: FakeStatusBus;
}

function harness(options: HarnessOptions = {}) {
  const provider = new FakeProvider(options.sandbox ?? {}, options.createError);
  const github = new FakeGitHub(options.prError);
  const logs = new FakeLogBus();
  const store = new FakeStore();
  const statusBus = options.statusBus;
  const deps: PipelineDeps = {
    sandboxes: provider,
    github,
    logs,
    ...(statusBus === undefined ? {} : { statusBus }),
    store,
    config: defaultPipelineConfig({
      env: { ANTHROPIC_API_KEY: "sk-ant-test-key-value" },
      ...options.config,
    }),
    ...(options.agent === undefined ? {} : { runAgent: options.agent }),
  };
  return { deps, provider, github, logs, store, statusBus };
}

/** An exec handler that reports a dirty tree, so the push stage engages. */
const dirtyTree: ExecHandler = (command) =>
  command.includes("status --porcelain")
    ? { ...OK, stdout: " M src/server.ts\n?? src/healthz.ts\n" }
    : OK;

const agentThat = (result: AgentRunResult) => async (): Promise<AgentRunResult> =>
  result;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runPipeline", () => {
  describe("happy path", () => {
    let fixture: ReturnType<typeof harness>;

    beforeEach(async () => {
      fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
      });
    });

    it("walks every state and opens a pull request", async () => {
      const outcome = await runPipeline(fixture.deps, RUN);

      assert.equal(outcome.status, "succeeded");
      assert.equal(outcome.phase, "succeeded");
      assert.equal(outcome.pullRequestUrl, "https://github.com/acme/widgets/pull/7");
      assert.equal(outcome.branch, "agent/run-1");
      assert.equal(outcome.error, null);
      assert.equal(outcome.sandboxDisposed, true);

      const statuses = fixture.store.statuses();
      assert.deepEqual(
        statuses.filter((status, index) => statuses[index - 1] !== status),
        ["starting", "cloning", "running", "pushing", "succeeded"],
      );
    });

    it("disposes the sandbox exactly once", async () => {
      await runPipeline(fixture.deps, RUN);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
    });

    it("reports token usage onto the run row", async () => {
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.inputTokens, CHANGED.inputTokens);
      assert.equal(outcome.outputTokens, CHANGED.outputTokens);
      assert.equal(fixture.store.final().inputTokens, CHANGED.inputTokens);
      assert.equal(fixture.store.final().outputTokens, CHANGED.outputTokens);
    });

    it("puts the summary and the real changed files in the PR body", async () => {
      await runPipeline(fixture.deps, RUN);
      const pr = fixture.github.prs[0];
      assert.ok(pr !== undefined);
      assert.ok(pr.body.includes(CHANGED.summary));
      assert.ok(pr.body.includes("src/healthz.ts"));
      assert.equal(pr.title, "Add a healthcheck endpoint");
    });

    it("never leaks the installation token or an env secret", async () => {
      await runPipeline(fixture.deps, RUN);
      const published = fixture.logs.messages();
      assert.ok(!published.includes(TOKEN), "token appeared in the log stream");
      assert.ok(!published.includes("sk-ant-test-key-value"));
      const pr = fixture.github.prs[0];
      assert.ok(pr !== undefined);
      assert.ok(!pr.body.includes(TOKEN), "token appeared in the PR body");
    });

    it("emits a log event for every transition", async () => {
      await runPipeline(fixture.deps, RUN);
      const messages = fixture.logs.messages();
      for (const phase of ["starting", "cloning", "running", "verifying", "pushing"]) {
        assert.ok(messages.includes(phase), `no log event mentions ${phase}`);
      }
      assert.ok(messages.includes("run finished: succeeded"));
    });

    it("locks the network down for the agent and restores it to push", async () => {
      await runPipeline(fixture.deps, RUN);
      const modes = fixture.provider.last?.networkPolicies.map((p) => p.mode);
      assert.deepEqual(modes, ["allowlist", "allowlist"]);
      const policies = fixture.provider.last?.networkPolicies ?? [];
      const locked = policies[0];
      const restored = policies[1];
      assert.ok(locked?.mode === "allowlist" && locked.hosts.length === 1);
      assert.ok(restored?.mode === "allowlist" && restored.hosts.length > 1);
    });

    it("installs dependencies while the network is still up", async () => {
      const fx = harness({
        sandbox: {
          exec: dirtyTree,
          mutableNetwork: true,
          files: {
            "/workspace/repo/package.json": JSON.stringify({ scripts: {} }),
          },
        },
        agent: agentThat(CHANGED),
      });
      await runPipeline(fx.deps, RUN);
      const commands = fx.provider.last?.commands ?? [];
      const installIndex = commands.findIndex((c) => c.startsWith("npm install"));
      assert.ok(installIndex >= 0, "dependencies were never installed");
      const policies = fx.provider.last?.networkPolicies ?? [];
      assert.equal(policies.length, 2, "network was not locked and restored");
    });
  });

  describe("network policy on a provider that cannot change it", () => {
    it("warns and carries on", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: false },
        agent: agentThat(CHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "succeeded");
      assert.ok(
        fixture.logs.messages().includes("cannot change the network policy"),
      );
      assert.equal(outcome.sandboxDisposed, true);
    });
  });

  describe("no changes", () => {
    it("succeeds without opening an empty pull request", async () => {
      const fixture = harness({
        sandbox: { mutableNetwork: true },
        agent: agentThat(UNCHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);

      assert.equal(outcome.status, "succeeded");
      assert.equal(outcome.changed, false);
      assert.equal(outcome.pullRequestUrl, null);
      assert.equal(fixture.github.prs.length, 0);
      assert.ok(fixture.logs.messages().includes("no files changed"));
      assert.ok(!fixture.store.statuses().includes("pushing"));
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
    });
  });

  describe("verification", () => {
    const withTests = (exec: ExecHandler): FakeSandboxOptions => ({
      mutableNetwork: true,
      exec,
      files: {
        "/workspace/repo/package.json": JSON.stringify({
          scripts: { test: "node --test" },
        }),
      },
    });

    it("skips verification when the repo has no test command", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "succeeded");
      assert.ok(fixture.logs.messages().includes("skipping verification"));
    });

    it("pushes when the tests pass", async () => {
      const fixture = harness({
        sandbox: withTests(dirtyTree),
        agent: agentThat(CHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "succeeded");
      assert.equal(outcome.pullRequestUrl, "https://github.com/acme/widgets/pull/7");
      assert.ok(fixture.logs.messages().includes("tests pass"));
    });

    it("repairs a red suite and then pushes", async () => {
      let testRuns = 0;
      const exec: ExecHandler = (command) => {
        if (command.startsWith("npm test")) {
          testRuns += 1;
          return testRuns === 1
            ? { exitCode: 1, stdout: "1 failing", stderr: "", timedOut: false }
            : OK;
        }
        return dirtyTree(command);
      };
      let agentCalls = 0;
      const fixture = harness({
        sandbox: withTests(exec),
        agent: async () => {
          agentCalls += 1;
          return { ...CHANGED, inputTokens: 100, outputTokens: 10 };
        },
      });

      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "succeeded");
      assert.equal(agentCalls, 2, "the agent was not asked to repair");
      assert.equal(testRuns, 2);
      // The repair run's tokens are added to the task run's.
      assert.equal(outcome.inputTokens, 200);
      assert.equal(fixture.github.prs.length, 1);
    });

    it("fails without a PR when the suite stays red", async () => {
      const exec: ExecHandler = (command) =>
        command.startsWith("npm test")
          ? { exitCode: 1, stdout: "still failing", stderr: "", timedOut: false }
          : dirtyTree(command);
      const fixture = harness({
        sandbox: withTests(exec),
        agent: agentThat(CHANGED),
        config: { maxRepairAttempts: 1 },
      });

      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "failed");
      assert.equal(fixture.github.prs.length, 0);
      assert.ok(outcome.error?.includes("still failing after"));
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
    });

    it("times out when the suite hangs", async () => {
      const exec: ExecHandler = (command) =>
        command.startsWith("npm test")
          ? { exitCode: 143, stdout: "", stderr: "", timedOut: true }
          : dirtyTree(command);
      const fixture = harness({
        sandbox: withTests(exec),
        agent: agentThat(CHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "timed_out");
      assert.equal(outcome.sandboxDisposed, true);
    });
  });

  describe("failure paths all dispose the sandbox", () => {
    it("clone failure", async () => {
      const exec: ExecHandler = (command) =>
        command.startsWith("git clone")
          ? {
              exitCode: 128,
              stdout: "",
              stderr: `fatal: could not read from https://x-access-token:${TOKEN}@github.com`,
              timedOut: false,
            }
          : OK;
      const fixture = harness({ sandbox: { exec }, agent: agentThat(CHANGED) });

      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
      // Even a failure message quoting the clone URL is scrubbed.
      assert.ok(!(outcome.error ?? "").includes(TOKEN));
      assert.ok(!fixture.logs.messages().includes(TOKEN));
      assert.equal(fixture.store.final().status, "failed");
    });

    it("agent throws", async () => {
      const fixture = harness({
        sandbox: { mutableNetwork: true },
        agent: async () => {
          throw new Error("model refused the task");
        },
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.error, "model refused the task");
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
    });

    it("pull request creation throws", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
        prError: new Error("GitHub returned 422"),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.pullRequestUrl, null);
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
    });

    it("an unexpected non-Error throw still cleans up and reports", async () => {
      const fixture = harness({
        sandbox: { mutableNetwork: true },
        agent: async () => {
          // eslint-disable-next-line @typescript-eslint/no-throw-literal
          throw "something very unexpected";
        },
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.error, "something very unexpected");
      assert.equal(fixture.provider.last?.disposeCalls, 1);
      assert.equal(fixture.store.final().status, "failed");
      assert.ok(fixture.store.final().finishedAt instanceof Date);
    });

    it("sandbox provisioning failure is reported with no sandbox to dispose", async () => {
      const fixture = harness({
        createError: new Error("no capacity on this host"),
        agent: agentThat(CHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.sandboxDisposed, false);
      assert.equal(fixture.provider.last, null);
      assert.equal(fixture.store.final().status, "failed");
      assert.ok(fixture.logs.messages().includes("no capacity on this host"));
    });

    it("a dispose that throws does not change the outcome", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true, disposeThrows: true },
        agent: agentThat(CHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "succeeded");
      assert.equal(outcome.pullRequestUrl, "https://github.com/acme/widgets/pull/7");
      assert.equal(fixture.provider.last?.disposeCalls, 1);
      assert.ok(fixture.logs.messages().includes("orphan reaper"));
      assert.equal(fixture.store.final().status, "succeeded");
    });
  });

  describe("cancellation", () => {
    it("cancelled before the sandbox exists", async () => {
      const fixture = harness({ agent: agentThat(CHANGED) });
      fixture.store.cancelled = true;

      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "cancelled");
      assert.equal(fixture.provider.created.length, 0);
      assert.equal(outcome.sandboxDisposed, false);
      assert.equal(fixture.store.final().status, "cancelled");
      assert.ok(fixture.logs.messages().includes("run cancelled"));
    });

    it("cancelled between stages still cleans up and reports", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
      });
      // Let the "starting" checkpoint through, cancel at the next one.
      fixture.store.cancelAfter = 1;

      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "cancelled");
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
      assert.equal(fixture.github.prs.length, 0);
      assert.ok(fixture.logs.messages().includes("sbx-1 disposed"));
    });

    it("cancelled inside the agent loop", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: async (input) => {
          // The pipeline hands the loop a live cancellation signal.
          assert.ok(input.isCancelled !== undefined);
          throw new CancelledError();
        },
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "cancelled");
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
      assert.equal(fixture.github.prs.length, 0);
      assert.equal(fixture.store.final().status, "cancelled");
    });
  });

  describe("overall timeout", () => {
    it("ends timed_out and disposes", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
        config: { runTimeoutSec: 0 },
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "timed_out");
      assert.equal(outcome.sandboxDisposed, false); // never got a sandbox
      assert.equal(fixture.store.final().status, "timed_out");
    });

    it("a git command that hangs ends timed_out with the sandbox gone", async () => {
      const exec: ExecHandler = (command) =>
        command.startsWith("git clone")
          ? { exitCode: 124, stdout: "", stderr: "", timedOut: true }
          : OK;
      const fixture = harness({ sandbox: { exec }, agent: agentThat(CHANGED) });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "timed_out");
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.provider.last?.disposeCalls, 1);
    });
  });

  // -------------------------------------------------------------------------
  // Status fan-out
  // -------------------------------------------------------------------------

  describe("status bus", () => {
    it("publishes every transition, ending with the terminal one", async () => {
      const statusBus = new FakeStatusBus();
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
        statusBus,
      });
      await runPipeline(fixture.deps, RUN);

      const seen = statusBus.statuses();
      // `verifying` has no RunStatus and is published as "running".
      assert.deepEqual(
        seen.filter((status, index) => seen[index - 1] !== status),
        ["queued", "starting", "cloning", "running", "pushing", "succeeded"],
      );

      const last = statusBus.published[statusBus.published.length - 1];
      assert.ok(last !== undefined);
      assert.equal(last.status, "succeeded");
      assert.equal(last.id, RUN.id);
      assert.equal(last.branch, "agent/run-1");
      assert.equal(last.pullRequestUrl, "https://github.com/acme/widgets/pull/7");
      assert.equal(last.error, null);
      assert.ok(last.finishedAt instanceof Date, "terminal record carries finishedAt");
      assert.deepEqual(last.request, REQUEST);
    });

    it("publishes the terminal transition on a failed run, with the error", async () => {
      const statusBus = new FakeStatusBus();
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        prError: new Error("github said no"),
        agent: agentThat(CHANGED),
        statusBus,
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "failed");

      const last = statusBus.published[statusBus.published.length - 1];
      assert.ok(last !== undefined);
      assert.equal(last.status, "failed");
      assert.equal(last.error, "github said no");
      assert.ok(last.finishedAt instanceof Date);
    });

    it("never carries a non-terminal record with finishedAt set", async () => {
      const statusBus = new FakeStatusBus();
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
        statusBus,
      });
      await runPipeline(fixture.deps, RUN);
      for (const record of statusBus.published.slice(0, -1)) {
        assert.equal(record.finishedAt, null, `${record.status} carried finishedAt`);
      }
    });

    it("survives a status bus that throws on every publish", async () => {
      const statusBus = new FakeStatusBus();
      statusBus.throwOn = "every";
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
        statusBus,
      });
      const outcome = await runPipeline(fixture.deps, RUN);

      // Exactly as if the bus were healthy: a notification channel may not
      // change the outcome of a run.
      assert.equal(outcome.status, "succeeded");
      assert.equal(outcome.pullRequestUrl, "https://github.com/acme/widgets/pull/7");
      assert.equal(outcome.sandboxDisposed, true);
      assert.equal(fixture.store.final().status, "succeeded");
      assert.ok(statusBus.published.length >= 6, "every transition was still attempted");
    });

    it("runs unchanged with no status bus at all", async () => {
      const fixture = harness({
        sandbox: { exec: dirtyTree, mutableNetwork: true },
        agent: agentThat(CHANGED),
      });
      const outcome = await runPipeline(fixture.deps, RUN);
      assert.equal(outcome.status, "succeeded");
    });
  });
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("helpers", () => {
  it("redact removes every occurrence of a secret", () => {
    assert.equal(redact(`a ${TOKEN} b ${TOKEN}`, [TOKEN]), "a *** b ***");
  });

  it("redact ignores values too short to be a secret", () => {
    assert.equal(redact("prod", ["prod"]), "prod");
  });

  it("withToken builds a credential URL without mangling the path", () => {
    assert.equal(
      withToken("https://github.com/acme/widgets.git", "t0kent0ken"),
      "https://x-access-token:t0kent0ken@github.com/acme/widgets.git",
    );
  });

  it("pullRequestTitle takes the first line and caps its length", () => {
    assert.equal(pullRequestTitle("Fix the bug\nmore detail"), "Fix the bug");
    assert.equal(pullRequestTitle("x".repeat(200)).length, 72);
    assert.equal(pullRequestTitle(""), "Automated change");
  });

  it("pullRequestBody lists files and carries no secrets", () => {
    const body = pullRequestBody(
      `summary mentioning ${TOKEN}`,
      ["a.ts", "b.ts"],
      [TOKEN],
    );
    assert.ok(!body.includes(TOKEN));
    assert.ok(body.includes("- `a.ts`"));
    assert.ok(body.includes("- `b.ts`"));
  });

  it("parsePorcelain is what decides whether a PR is opened at all", () => {
    assert.deepEqual(parsePorcelain(""), []);
    assert.deepEqual(parsePorcelain("\n"), []);
    assert.deepEqual(
      parsePorcelain(" M src/a.ts\n?? src/b.ts\nR  old.ts -> new.ts\n"),
      ["new.ts", "src/a.ts", "src/b.ts"],
    );
    assert.deepEqual(parsePorcelain('?? "with space.ts"\n'), ["with space.ts"]);
  });

  it("detectTestCommand reads package.json, then Makefile, then gives up", async () => {
    const pkg = new FakeSandbox("r", {
      files: {
        "/w/package.json": JSON.stringify({ scripts: { test: "vitest" } }),
      },
    });
    assert.deepEqual(await detectTestCommand(pkg, "/w"), {
      command: "npm test --silent",
      source: "package.json",
    });

    const placeholder = new FakeSandbox("r", {
      files: {
        "/w/package.json": JSON.stringify({
          scripts: { test: 'echo "Error: no test specified" && exit 1' },
        }),
      },
    });
    assert.equal(await detectTestCommand(placeholder, "/w"), null);

    const make = new FakeSandbox("r", {
      files: { "/w/Makefile": "build:\n\tgo build\n\ntest:\n\tgo test ./...\n" },
    });
    assert.deepEqual(await detectTestCommand(make, "/w"), {
      command: "make test",
      source: "Makefile",
    });

    const bare = new FakeSandbox("r", {});
    assert.equal(await detectTestCommand(bare, "/w"), null);
  });
});
