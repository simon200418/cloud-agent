/**
 * Shared contracts for the cloud coding agent.
 *
 * Every module depends on this file and on nothing else of each other's.
 * The sandbox seam in particular is load-bearing: the whole project plan
 * is to run on E2B in week 1 and swap in a self-built Docker layer in
 * week 3 WITHOUT touching anything above this interface.
 */

import type { Readable } from "node:stream";

// ---------------------------------------------------------------------------
// Sandbox — the core of this project
// ---------------------------------------------------------------------------

export interface SandboxLimits {
  /** Fractional CPUs, e.g. 1.5. */
  readonly cpus: number;
  readonly memoryMb: number;
  readonly diskMb: number;
  /** Kill the sandbox after this many seconds of wall clock, no matter what. */
  readonly maxLifetimeSec: number;
  /** Kill it after this long with no command activity. */
  readonly idleTimeoutSec: number;
}

export type NetworkPolicy =
  /** No outbound network at all. */
  | { readonly mode: "none" }
  /** Outbound allowed only to these hosts; everything else refused. */
  | { readonly mode: "allowlist"; readonly hosts: readonly string[] }
  /** Unrestricted. Development only; never the default. */
  | { readonly mode: "open" };

export interface SandboxSpec {
  readonly runId: string;
  readonly image: string;
  readonly limits: SandboxLimits;
  readonly network: NetworkPolicy;
  /** Injected into the sandbox process environment. Secrets live here. */
  readonly env: Readonly<Record<string, string>>;
  /** Absolute path inside the sandbox where the repo is checked out. */
  readonly workdir: string;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the command was killed by the per-command timeout. */
  readonly timedOut: boolean;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly timeoutSec?: number;
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * One running sandbox.
 *
 * Implementations MUST guarantee that dispose() leaves no container,
 * volume or process behind, including when the agent crashed mid-run or
 * the host restarted. Orphaned containers after a crash are the expected
 * first bug; the cleanup path is a first-class feature, not an afterthought.
 */
export interface Sandbox {
  readonly id: string;
  readonly runId: string;
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  /** Line-oriented stdout+stderr for the lifetime of the sandbox. */
  logs(): Readable;
  writeFile(path: string, contents: string): Promise<void>;
  readFile(path: string): Promise<string>;
  /** Idempotent. Safe to call twice, safe to call on an already-dead sandbox. */
  dispose(): Promise<void>;
}

/**
 * The swappable seam. `E2BSandboxProvider` in week 1,
 * `DockerSandboxProvider` from week 3.
 */
export interface SandboxProvider {
  readonly name: "e2b" | "docker";
  create(spec: SandboxSpec): Promise<Sandbox>;
  /** Reclaim anything left behind by a previous process. Run on boot. */
  reapOrphans(): Promise<number>;
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export type RunStatus =
  | "queued"
  | "starting"
  | "cloning"
  | "running"
  | "pushing"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface RunRequest {
  readonly userId: string;
  readonly installationId: number;
  readonly repoFullName: string;
  readonly baseBranch: string;
  /** What the user asked the agent to do, in their own words. */
  readonly task: string;
}

export interface RunRecord {
  readonly id: string;
  readonly status: RunStatus;
  readonly request: RunRequest;
  readonly sandboxId: string | null;
  readonly branch: string | null;
  readonly pullRequestUrl: string | null;
  readonly error: string | null;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Log streaming
// ---------------------------------------------------------------------------

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEvent {
  readonly runId: string;
  readonly ts: number;
  readonly level: LogLevel;
  /** Which part emitted this: "sandbox", "agent", "git", "system". */
  readonly source: string;
  readonly message: string;
}

/** Fan-out from the worker to every browser watching a run. */
export interface LogBus {
  publish(event: LogEvent): Promise<void>;
  subscribe(runId: string, handler: (event: LogEvent) => void): () => void;
  /** Replay for a browser that connected late. */
  history(runId: string, limit?: number): Promise<LogEvent[]>;
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

export interface RepoCheckout {
  readonly cloneUrl: string;
  /** Short-lived installation token. Never log this. */
  readonly token: string;
  readonly baseBranch: string;
  readonly headBranch: string;
}

export interface PullRequestResult {
  readonly url: string;
  readonly number: number;
}

export interface GitHubService {
  /** Mint a scoped, expiring installation token. */
  installationToken(installationId: number): Promise<string>;
  prepareCheckout(
    installationId: number,
    repoFullName: string,
    baseBranch: string,
    runId: string,
  ): Promise<RepoCheckout>;
  openPullRequest(
    installationId: number,
    repoFullName: string,
    checkout: RepoCheckout,
    title: string,
    body: string,
  ): Promise<PullRequestResult>;
}

// ---------------------------------------------------------------------------
// Agent runner (runs INSIDE the sandbox)
// ---------------------------------------------------------------------------

export interface AgentRunResult {
  readonly changed: boolean;
  readonly summary: string;
  readonly filesTouched: readonly string[];
  readonly inputTokens: number;
  readonly outputTokens: number;
}
