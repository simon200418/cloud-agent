/**
 * The run state machine.
 *
 *   queued -> starting -> cloning -> running -> verifying -> pushing
 *          -> succeeded | failed | timed_out | cancelled
 *
 * Two invariants hold above everything else in this file:
 *
 *   1. The sandbox is disposed on every exit path. Success, failure,
 *      timeout, cancellation, or a throw nobody predicted — the `finally`
 *      block runs and the container goes away. Orphaned containers are the
 *      expected first bug of this project; this is where it is prevented.
 *
 *   2. Every transition is published to the LogBus, announced on the optional
 *      RunStatusBus and written to the Run row. A user watching in the browser
 *      sees the whole run without anybody reading a server log. Both buses are
 *      fail-soft: the Run row is the authority, they are only notifications.
 *
 * Note on `verifying`: `RunStatus` in src/types.ts has no "verifying"
 * member and that file is shared, so the verify stage is modelled here as a
 * `RunPhase` and reported to the LogBus, while the persisted status stays
 * "running". Widening RunStatus later is a one-line change here.
 */

import type {
  AgentRunResult,
  GitHubService,
  LogBus,
  LogLevel,
  NetworkPolicy,
  RepoCheckout,
  RunRecord,
  RunRequest,
  RunStatus,
  Sandbox,
  SandboxLimits,
  SandboxProvider,
} from "../types.js";
import { CONFIG_DEFAULTS } from "../config.js";
import type { RunStatusBus } from "../logbus/redis-bus.js";
import {
  CancelledError,
  DEFAULT_MAX_STEPS,
  DEFAULT_MODEL_ID,
  gitChangedFiles,
  runAgent as defaultRunAgent,
  type AgentRunner,
} from "../runner/index.js";
import { shellQuote } from "../runner/tools.js";

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/** Internal phases. `verifying` has no RunStatus; it persists as "running". */
export type RunPhase =
  | "queued"
  | "starting"
  | "cloning"
  | "running"
  | "verifying"
  | "pushing"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out";

export function phaseToStatus(phase: RunPhase): RunStatus {
  return phase === "verifying" ? "running" : phase;
}

export const TERMINAL_PHASES: readonly RunPhase[] = [
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
];

/** The slice of the database this pipeline needs. Injected, never imported. */
export interface RunPatch {
  readonly status?: RunStatus;
  readonly headBranch?: string | null;
  readonly pullRequestUrl?: string | null;
  readonly error?: string | null;
  readonly sandboxId?: string | null;
  readonly startedAt?: Date;
  readonly finishedAt?: Date;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface RunStore {
  updateRun(runId: string, patch: RunPatch): Promise<void>;
  /** Polled between stages and inside the agent loop. */
  isCancelled(runId: string): Promise<boolean>;
  /** Called once the sandbox is gone, so orphan reaping can skip it. */
  recordSandboxDisposed?(runId: string, sandboxId: string): Promise<void>;
}

export interface PipelineConfig {
  readonly image: string;
  readonly limits: SandboxLimits;
  /** Policy while cloning and pushing, i.e. whenever git needs GitHub. */
  readonly network: NetworkPolicy;
  /** Policy while the agent and the tests run. Codex-style lockdown. */
  readonly lockedNetwork: NetworkPolicy;
  readonly workdir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maxSteps: number;
  readonly modelId: string;
  readonly runTimeoutSec: number;
  readonly gitTimeoutSec: number;
  readonly installTimeoutSec: number;
  readonly testTimeoutSec: number;
  /** How many times the agent may try to fix a red test suite. */
  readonly maxRepairAttempts: number;
  readonly commitAuthorName: string;
  readonly commitAuthorEmail: string;
}

export const DEFAULT_LIMITS: SandboxLimits = {
  cpus: 2,
  memoryMb: 4096,
  diskMb: 8192,
  maxLifetimeSec: 60 * 45,
  idleTimeoutSec: 60 * 10,
};

export function defaultPipelineConfig(
  overrides: Partial<PipelineConfig> = {},
): PipelineConfig {
  return {
    // config.ts owns the image name; see CONFIG_DEFAULTS.SANDBOX_IMAGE.
    image: CONFIG_DEFAULTS.SANDBOX_IMAGE,
    limits: DEFAULT_LIMITS,
    network: {
      mode: "allowlist",
      hosts: ["github.com", "api.github.com", "api.anthropic.com", "registry.npmjs.org"],
    },
    lockedNetwork: { mode: "allowlist", hosts: ["api.anthropic.com"] },
    workdir: "/workspace/repo",
    env: {},
    maxSteps: DEFAULT_MAX_STEPS,
    modelId: DEFAULT_MODEL_ID,
    runTimeoutSec: 60 * 30,
    gitTimeoutSec: 300,
    installTimeoutSec: 600,
    testTimeoutSec: 900,
    maxRepairAttempts: 2,
    commitAuthorName: "cloud-agent[bot]",
    commitAuthorEmail: "cloud-agent[bot]@users.noreply.github.com",
    ...overrides,
  };
}

export interface PipelineDeps {
  readonly sandboxes: SandboxProvider;
  readonly github: GitHubService;
  readonly logs: LogBus;
  /**
   * Optional fan-out of status transitions to watching browsers. Without it a
   * browser only learns a run moved on its next poll. Treated exactly like the
   * LogBus: a statusBus that throws is swallowed, because a broken notification
   * channel must never fail a run that is otherwise fine.
   */
  readonly statusBus?: RunStatusBus | undefined;
  readonly store: RunStore;
  readonly config: PipelineConfig;
  /** Injected so tests never reach a model. */
  readonly runAgent?: AgentRunner;
  readonly now?: () => number;
}

export interface PipelineRun {
  readonly id: string;
  readonly request: RunRequest;
  /** When the Run row was created. Only used to fill out published records. */
  readonly createdAt?: Date;
}

export interface PipelineOutcome {
  readonly runId: string;
  readonly status: RunStatus;
  readonly phase: RunPhase;
  readonly branch: string | null;
  readonly pullRequestUrl: string | null;
  readonly error: string | null;
  readonly changed: boolean;
  readonly filesTouched: readonly string[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** True exactly when dispose() was attempted. The core invariant. */
  readonly sandboxDisposed: boolean;
}

export class RunTimeoutError extends Error {
  constructor(message = "run exceeded its time budget") {
    super(message);
    this.name = "RunTimeoutError";
  }
}

export class StageFailedError extends Error {
  readonly phase: RunPhase;
  constructor(phase: RunPhase, message: string) {
    super(message);
    this.name = "StageFailedError";
    this.phase = phase;
  }
}

/** Providers that can tighten the network mid-run implement this. */
interface NetworkMutableSandbox {
  setNetworkPolicy(policy: NetworkPolicy): Promise<void>;
}

function isNetworkMutable(
  sandbox: Sandbox,
): sandbox is Sandbox & NetworkMutableSandbox {
  return (
    typeof (sandbox as Partial<NetworkMutableSandbox>).setNetworkPolicy ===
    "function"
  );
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

export async function runPipeline(
  deps: PipelineDeps,
  run: PipelineRun,
): Promise<PipelineOutcome> {
  const { config, store, logs, github, sandboxes } = deps;
  const now = deps.now ?? (() => Date.now());
  const agent = deps.runAgent ?? defaultRunAgent;

  /** Anything in here is scrubbed from every log line, error and PR body. */
  const secrets: string[] = [];
  for (const value of Object.values(config.env)) {
    if (value.length >= 8) secrets.push(value);
  }

  const emit = async (
    level: LogLevel,
    source: string,
    message: string,
  ): Promise<void> => {
    try {
      await logs.publish({
        runId: run.id,
        ts: now(),
        level,
        source,
        message: redact(message, secrets),
      });
    } catch {
      // A broken log bus must never take a run down with it.
    }
  };

  let phase: RunPhase = "queued";
  let sandbox: Sandbox | null = null;
  let sandboxDisposed = false;
  let branch: string | null = null;
  let pullRequestUrl: string | null = null;
  let errorMessage: string | null = null;
  let agentResult: AgentRunResult | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let changedFiles: string[] = [];
  let finishedAt: Date | null = null;

  const createdAt = run.createdAt ?? new Date(now());

  /**
   * Fan the current phase out to watching browsers.
   *
   * Fail-soft by the same rule as `emit`: the status bus is a notification
   * channel, the Run row is the authority, and a Redis hiccup here must not
   * cost a run that is otherwise completing fine.
   */
  const announce = async (): Promise<void> => {
    if (deps.statusBus === undefined) return;
    const record: RunRecord = {
      id: run.id,
      status: phaseToStatus(phase),
      request: run.request,
      sandboxId: sandbox?.id ?? null,
      branch,
      pullRequestUrl,
      error: errorMessage,
      createdAt,
      finishedAt,
    };
    try {
      await deps.statusBus.publishStatus(record);
    } catch {
      // A broken status bus must never take a run down with it.
    }
  };

  const deadlineAt = now() + config.runTimeoutSec * 1000;
  const aborter = new AbortController();
  let deadlineFired = false;
  const deadlineTimer = setTimeout(
    () => {
      deadlineFired = true;
      aborter.abort();
    },
    Math.max(0, config.runTimeoutSec * 1000),
  );
  // Never hold the event loop open for a timer we only read.
  deadlineTimer.unref?.();

  const transition = async (next: RunPhase, note?: string): Promise<void> => {
    phase = next;
    await store.updateRun(run.id, { status: phaseToStatus(next) });
    await emit("info", "system", note ?? `→ ${next}`);
    await announce();
  };

  /** Cancellation and the wall clock, checked between every stage. */
  const checkpoint = async (): Promise<void> => {
    if (deadlineFired || now() >= deadlineAt) {
      throw new RunTimeoutError();
    }
    if (await store.isCancelled(run.id)) {
      throw new CancelledError();
    }
  };

  const execOrFail = async (
    sb: Sandbox,
    command: string,
    label: string,
    timeoutSec: number,
  ): Promise<string> => {
    const result = await sb.exec(command, {
      cwd: config.workdir,
      timeoutSec,
    });
    if (result.timedOut) {
      throw new RunTimeoutError(`${label} timed out after ${timeoutSec}s`);
    }
    if (result.exitCode !== 0) {
      throw new StageFailedError(
        phase,
        `${label} failed (exit ${result.exitCode}): ` +
          redact(result.stderr.trim() || result.stdout.trim(), secrets),
      );
    }
    return result.stdout;
  };

  try {
    await emit("info", "system", `run queued for ${run.request.repoFullName}`);
    await announce();

    // ---- starting -------------------------------------------------------
    await checkpoint();
    await store.updateRun(run.id, {
      status: "starting",
      startedAt: new Date(now()),
    });
    phase = "starting";
    await emit("info", "system", "→ starting: provisioning sandbox");
    await announce();

    sandbox = await sandboxes.create({
      runId: run.id,
      image: config.image,
      limits: config.limits,
      network: config.network,
      env: config.env,
      workdir: config.workdir,
    });
    await store.updateRun(run.id, { sandboxId: sandbox.id });
    await emit(
      "info",
      "sandbox",
      `sandbox ${sandbox.id} up (${sandboxes.name}, ${config.image})`,
    );

    // ---- cloning --------------------------------------------------------
    await checkpoint();
    await transition("cloning", "→ cloning: fetching the repository");

    const checkout: RepoCheckout = await github.prepareCheckout(
      run.request.installationId,
      run.request.repoFullName,
      run.request.baseBranch,
      run.id,
    );
    secrets.push(checkout.token);
    branch = checkout.headBranch;
    await store.updateRun(run.id, { headBranch: branch });

    const authUrl = withToken(checkout.cloneUrl, checkout.token);
    const parent = parentDir(config.workdir);
    await execOrFail(
      sandbox,
      `mkdir -p ${shellQuote(parent)}`,
      "mkdir workdir",
      30,
    );
    // The clone command carries the token, so it is never logged.
    await execOrFail(
      sandbox,
      `git clone --depth 1 --branch ${shellQuote(checkout.baseBranch)} ` +
        `${shellQuote(authUrl)} ${shellQuote(config.workdir)}`,
      "git clone",
      config.gitTimeoutSec,
    );
    await emit(
      "info",
      "git",
      `cloned ${run.request.repoFullName}@${checkout.baseBranch}`,
    );

    await execOrFail(
      sandbox,
      `git -C ${shellQuote(config.workdir)} checkout -b ${shellQuote(branch)}`,
      "git checkout -b",
      config.gitTimeoutSec,
    );
    await execOrFail(
      sandbox,
      `git -C ${shellQuote(config.workdir)} config user.name ${shellQuote(config.commitAuthorName)} && ` +
        `git -C ${shellQuote(config.workdir)} config user.email ${shellQuote(config.commitAuthorEmail)}`,
      "git config",
      30,
    );
    await emit("info", "git", `working on branch ${branch}`);

    // Dependencies are installed here, with the network still up, because
    // the agent stage below runs locked down.
    await installDependencies(sandbox, config, emit);

    // ---- network lockdown ----------------------------------------------
    await applyNetwork(
      sandbox,
      config.lockedNetwork,
      "locking network down for the agent stage",
      emit,
    );

    // ---- running --------------------------------------------------------
    await checkpoint();
    await transition("running", "→ running: handing the task to the agent");

    agentResult = await agent({
      sandbox,
      workdir: config.workdir,
      task: run.request.task,
      repoFullName: run.request.repoFullName,
      baseBranch: checkout.baseBranch,
      headBranch: branch,
      maxSteps: config.maxSteps,
      modelId: config.modelId,
      log: (level, message) => emit(level, "agent", message),
      isCancelled: () => store.isCancelled(run.id),
      abortSignal: aborter.signal,
    });
    inputTokens += agentResult.inputTokens;
    outputTokens += agentResult.outputTokens;
    await store.updateRun(run.id, { inputTokens, outputTokens });
    await emit(
      "info",
      "agent",
      `agent used ${agentResult.inputTokens} input / ${agentResult.outputTokens} output tokens`,
    );

    changedFiles = [...agentResult.filesTouched];

    // ---- nothing changed: stop before an empty pull request -------------
    if (!agentResult.changed) {
      await emit(
        "info",
        "system",
        "no files changed — finishing without opening a pull request",
      );
      phase = "succeeded";
      errorMessage = null;
    } else {
      // ---- verifying ----------------------------------------------------
      await checkpoint();
      phase = "verifying";
      await store.updateRun(run.id, { status: phaseToStatus("verifying") });
      await emit("info", "system", "→ verifying: running the project's tests");
      await announce();

      const verify = await verifyWithRepairs({
        sandbox,
        config,
        emit,
        checkpoint,
        run,
        agent,
        checkout,
        branch,
        aborter,
        store,
      });
      inputTokens += verify.inputTokens;
      outputTokens += verify.outputTokens;
      if (verify.inputTokens > 0 || verify.outputTokens > 0) {
        await store.updateRun(run.id, { inputTokens, outputTokens });
      }
      if (!verify.passed) {
        throw new StageFailedError(
          "verifying",
          `tests still failing after ${config.maxRepairAttempts} repair attempt(s); ` +
            "no pull request was opened",
        );
      }

      // Repairs may have touched more files.
      changedFiles = await gitChangedFiles(sandbox, config.workdir);
      if (changedFiles.length === 0) {
        await emit(
          "warn",
          "system",
          "working tree is clean after verification — nothing to push",
        );
        phase = "succeeded";
      } else {
        // ---- pushing ----------------------------------------------------
        await checkpoint();
        await applyNetwork(
          sandbox,
          config.network,
          "restoring network for push",
          emit,
        );
        await transition("pushing", "→ pushing: committing and opening a PR");

        const title = pullRequestTitle(run.request.task);
        await execOrFail(
          sandbox,
          `git -C ${shellQuote(config.workdir)} add -A`,
          "git add",
          config.gitTimeoutSec,
        );
        await execOrFail(
          sandbox,
          `git -C ${shellQuote(config.workdir)} commit -m ${shellQuote(
            commitMessage(title, agentResult.summary),
          )}`,
          "git commit",
          config.gitTimeoutSec,
        );
        await execOrFail(
          sandbox,
          `git -C ${shellQuote(config.workdir)} push --set-upstream origin ${shellQuote(branch)}`,
          "git push",
          config.gitTimeoutSec,
        );
        await emit("info", "git", `pushed ${changedFiles.length} file(s) to ${branch}`);

        const pr = await github.openPullRequest(
          run.request.installationId,
          run.request.repoFullName,
          checkout,
          title,
          pullRequestBody(agentResult.summary, changedFiles, secrets),
        );
        pullRequestUrl = pr.url;
        await store.updateRun(run.id, { pullRequestUrl });
        await emit("info", "github", `opened pull request #${pr.number}: ${pr.url}`);

        phase = "succeeded";
      }
    }
  } catch (error) {
    phase = classify(error, deadlineFired);
    errorMessage = redact(messageOf(error), secrets);
    await emit(
      phase === "cancelled" ? "warn" : "error",
      "system",
      `run ${phase}: ${errorMessage}`,
    );
  } finally {
    clearTimeout(deadlineTimer);

    // ---- mandatory cleanup ----------------------------------------------
    // Nothing above may skip this. Dispose is idempotent by contract, and
    // a failure here is reported but never changes the run's outcome.
    if (sandbox !== null) {
      const id = sandbox.id;
      try {
        await sandbox.dispose();
        sandboxDisposed = true;
        await emit("info", "sandbox", `sandbox ${id} disposed`);
        if (store.recordSandboxDisposed !== undefined) {
          try {
            await store.recordSandboxDisposed(run.id, id);
          } catch (error) {
            await emit(
              "warn",
              "sandbox",
              `could not record disposal of ${id}: ${messageOf(error)}`,
            );
          }
        }
      } catch (error) {
        sandboxDisposed = true; // attempted; the reaper owns it from here
        await emit(
          "error",
          "sandbox",
          `sandbox ${id} failed to dispose, leaving it to the orphan reaper: ` +
            redact(messageOf(error), secrets),
        );
      }
    }

    // ---- final row + final log line, on every path ------------------------
    finishedAt = new Date(now());
    try {
      await store.updateRun(run.id, {
        status: phaseToStatus(phase),
        finishedAt,
        error: errorMessage,
        inputTokens,
        outputTokens,
        pullRequestUrl,
        headBranch: branch,
      });
    } catch (error) {
      await emit(
        "error",
        "system",
        `could not write the final run row: ${messageOf(error)}`,
      );
    }
    await emit(
      phase === "succeeded" ? "info" : "error",
      "system",
      `run finished: ${phaseToStatus(phase)}`,
    );
    // The transition that matters most to a watching browser: without it the
    // page waits for its next poll to learn the run is over.
    await announce();
  }

  return {
    runId: run.id,
    status: phaseToStatus(phase),
    phase,
    branch,
    pullRequestUrl,
    error: errorMessage,
    changed: agentResult?.changed ?? false,
    filesTouched: changedFiles,
    inputTokens,
    outputTokens,
    sandboxDisposed,
  };
}

// ---------------------------------------------------------------------------
// Stages that are worth naming
// ---------------------------------------------------------------------------

type Emit = (level: LogLevel, source: string, message: string) => Promise<void>;

async function applyNetwork(
  sandbox: Sandbox,
  policy: NetworkPolicy,
  note: string,
  emit: Emit,
): Promise<void> {
  if (!isNetworkMutable(sandbox)) {
    await emit(
      "warn",
      "sandbox",
      `${note}: provider cannot change the network policy mid-run, continuing with the policy it was created with`,
    );
    return;
  }
  try {
    await sandbox.setNetworkPolicy(policy);
    await emit("info", "sandbox", `${note}: network is now "${policy.mode}"`);
  } catch (error) {
    await emit(
      "warn",
      "sandbox",
      `${note}: failed (${messageOf(error)}), continuing`,
    );
  }
}

async function installDependencies(
  sandbox: Sandbox,
  config: PipelineConfig,
  emit: Emit,
): Promise<void> {
  const manifest = await tryReadFile(
    sandbox,
    `${config.workdir}/package.json`,
  );
  if (manifest === null) {
    await emit(
      "info",
      "system",
      "no package.json — skipping dependency install",
    );
    return;
  }
  const hasLock =
    (await tryReadFile(sandbox, `${config.workdir}/package-lock.json`)) !== null;
  const command = hasLock ? "npm ci" : "npm install";
  await emit("info", "system", `installing dependencies with \`${command}\``);
  const result = await sandbox.exec(command, {
    cwd: config.workdir,
    timeoutSec: config.installTimeoutSec,
  });
  if (result.timedOut || result.exitCode !== 0) {
    // Not fatal: plenty of tasks need no dependencies at all. The agent will
    // find out soon enough, and it cannot install them itself once locked.
    await emit(
      "warn",
      "system",
      `dependency install did not succeed (exit ${result.exitCode}${result.timedOut ? ", timed out" : ""}); ` +
        "the agent will run without them",
    );
    return;
  }
  await emit("info", "system", "dependencies installed");
}

export interface TestCommand {
  readonly command: string;
  readonly source: "package.json" | "Makefile";
}

/**
 * Find the project's own test command. Never invents one: a repository with
 * no test script is verified by skipping verification, not by guessing.
 */
export async function detectTestCommand(
  sandbox: Sandbox,
  workdir: string,
): Promise<TestCommand | null> {
  const manifest = await tryReadFile(sandbox, `${workdir}/package.json`);
  if (manifest !== null) {
    const script = readTestScript(manifest);
    if (script !== null) {
      return { command: "npm test --silent", source: "package.json" };
    }
  }
  const makefile = await tryReadFile(sandbox, `${workdir}/Makefile`);
  if (makefile !== null && /^test\s*:/m.test(makefile)) {
    return { command: "make test", source: "Makefile" };
  }
  return null;
}

function readTestScript(manifest: string): string | null {
  try {
    const parsed: unknown = JSON.parse(manifest);
    if (typeof parsed !== "object" || parsed === null) return null;
    const scripts = (parsed as { scripts?: unknown }).scripts;
    if (typeof scripts !== "object" || scripts === null) return null;
    const test = (scripts as Record<string, unknown>)["test"];
    if (typeof test !== "string") return null;
    const trimmed = test.trim();
    if (trimmed.length === 0) return null;
    // The npm init placeholder is not a test suite.
    if (trimmed.includes("no test specified")) return null;
    return trimmed;
  } catch {
    return null;
  }
}

async function tryReadFile(
  sandbox: Sandbox,
  path: string,
): Promise<string | null> {
  try {
    return await sandbox.readFile(path);
  } catch {
    return null;
  }
}

interface VerifyArgs {
  readonly sandbox: Sandbox;
  readonly config: PipelineConfig;
  readonly emit: Emit;
  readonly checkpoint: () => Promise<void>;
  readonly run: PipelineRun;
  readonly agent: AgentRunner;
  readonly checkout: RepoCheckout;
  readonly branch: string;
  readonly aborter: AbortController;
  readonly store: RunStore;
}

interface VerifyResult {
  readonly passed: boolean;
  readonly skipped: boolean;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * Run the project's tests; on red, hand the output back to the agent for a
 * bounded number of repair attempts. A run that cannot get to green does
 * not get a pull request.
 */
async function verifyWithRepairs(args: VerifyArgs): Promise<VerifyResult> {
  const { sandbox, config, emit, checkpoint, run, agent, checkout, branch } = args;

  const detected = await detectTestCommand(sandbox, config.workdir);
  if (detected === null) {
    await emit(
      "warn",
      "system",
      "no test script found in package.json or Makefile — skipping verification",
    );
    return { passed: true, skipped: true, inputTokens: 0, outputTokens: 0 };
  }
  await emit(
    "info",
    "system",
    `verifying with \`${detected.command}\` (from ${detected.source})`,
  );

  let inputTokens = 0;
  let outputTokens = 0;

  for (let attempt = 0; attempt <= config.maxRepairAttempts; attempt += 1) {
    await checkpoint();
    const result = await sandbox.exec(detected.command, {
      cwd: config.workdir,
      timeoutSec: config.testTimeoutSec,
    });
    if (result.timedOut) {
      throw new RunTimeoutError(
        `\`${detected.command}\` timed out after ${config.testTimeoutSec}s`,
      );
    }
    if (result.exitCode === 0) {
      await emit(
        "info",
        "system",
        attempt === 0 ? "tests pass" : `tests pass after ${attempt} repair attempt(s)`,
      );
      return { passed: true, skipped: false, inputTokens, outputTokens };
    }

    const output = clipTail(
      `${result.stdout}\n${result.stderr}`.trim(),
      8000,
    );
    await emit(
      "warn",
      "system",
      `tests failed (exit ${result.exitCode})`,
    );

    if (attempt === config.maxRepairAttempts) {
      await emit(
        "error",
        "system",
        `out of repair attempts (${config.maxRepairAttempts})`,
      );
      return { passed: false, skipped: false, inputTokens, outputTokens };
    }

    await checkpoint();
    await emit(
      "info",
      "agent",
      `repair attempt ${attempt + 1}/${config.maxRepairAttempts}`,
    );
    const repair = await agent({
      sandbox,
      workdir: config.workdir,
      task:
        `The change you just made leaves the test suite red. ` +
        `\`${detected.command}\` exited ${result.exitCode}.\n\n` +
        `Original task:\n${run.request.task}\n\n` +
        `Test output (tail):\n${output}\n\n` +
        "Fix the failures. Do not weaken or delete tests to make them pass.",
      repoFullName: run.request.repoFullName,
      baseBranch: checkout.baseBranch,
      headBranch: branch,
      maxSteps: config.maxSteps,
      modelId: config.modelId,
      log: (level, message) => emit(level, "agent", message),
      isCancelled: () => args.store.isCancelled(run.id),
      abortSignal: args.aborter.signal,
    });
    inputTokens += repair.inputTokens;
    outputTokens += repair.outputTokens;
  }

  return { passed: false, skipped: false, inputTokens, outputTokens };
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

export function classify(error: unknown, deadlineFired: boolean): RunPhase {
  if (error instanceof CancelledError) return "cancelled";
  if (error instanceof RunTimeoutError) return "timed_out";
  if (deadlineFired) return "timed_out";
  if (error instanceof Error && error.name === "AbortError") return "timed_out";
  return "failed";
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Strip every known secret from a string. Applied to logs, errors, PR bodies. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    out = out.split(secret).join("***");
  }
  return out;
}

export function withToken(cloneUrl: string, token: string): string {
  const url = new URL(cloneUrl);
  url.username = "x-access-token";
  url.password = token;
  return url.toString();
}

function parentDir(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

export function pullRequestTitle(task: string): string {
  const firstLine = task.split("\n")[0]?.trim() ?? "";
  const cleaned = firstLine.length > 0 ? firstLine : "Automated change";
  return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned;
}

function commitMessage(title: string, summary: string): string {
  return `${title}\n\n${summary.trim()}`;
}

/**
 * The PR body carries the agent's summary and the files it touched, and
 * nothing else. No tokens, no environment, no command transcripts.
 */
export function pullRequestBody(
  summary: string,
  filesTouched: readonly string[],
  secrets: readonly string[],
): string {
  const files =
    filesTouched.length === 0
      ? "_none recorded_"
      : filesTouched.map((file) => `- \`${file}\``).join("\n");
  return redact(
    [
      "## Summary",
      "",
      summary.trim(),
      "",
      "## Files changed",
      "",
      files,
      "",
      "---",
      "",
      "Opened by the cloud coding agent. Review before merging.",
    ].join("\n"),
    secrets,
  );
}

function clipTail(text: string, max: number): string {
  return text.length <= max ? text : `…\n${text.slice(text.length - max)}`;
}
