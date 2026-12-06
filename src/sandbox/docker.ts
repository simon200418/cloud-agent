/**
 * DockerSandboxProvider — the self-built sandbox layer.
 *
 * One run gets one container and one named volume. The container is a
 * long-lived idle process (`sleep infinity`); work happens through
 * `docker exec`. That shape is chosen over "one container per command" because
 * a coding agent issues dozens of commands against a single mutating working
 * tree, and because process state (a dev server, a watch build) has to survive
 * between tool calls.
 *
 * Three things in here are easy to get wrong and are therefore written out
 * carefully rather than leaned on:
 *
 *   1. Stream demultiplexing. Docker multiplexes stdout and stderr down one
 *      socket behind an 8-byte frame header, and the frames do not align with
 *      TCP chunks. Concatenating chunks and splitting on the header "when you
 *      see it" works in testing and corrupts output under load. See
 *      DockerFrameDemuxer.
 *   2. Deadlines. A timer in this process dies with this process, so every
 *      deadline is enforced twice: once here, once by something that outlives
 *      a crash (`timeout` inside the container for per-command deadlines, the
 *      reaper for the sandbox lifetime).
 *   3. Cleanup. dispose() is the only path that removes resources, so it must
 *      be reachable from every failure, callable twice, and safe against a
 *      sandbox that is already gone.
 *
 * Network policy is honest about its limits: see resolveNetworkPolicy.
 */

import Dockerode from "dockerode";
import { PassThrough, Readable } from "node:stream";

import type {
  ExecOptions,
  ExecResult,
  NetworkPolicy,
  Sandbox,
  SandboxLimits,
  SandboxProvider,
  SandboxSpec,
} from "../types.js";
import {
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_GID,
  SANDBOX_UID,
  ensureSandboxImage,
  isNotFound,
  normalizeTarName,
  tarArchive,
  untarEntries,
} from "./image.js";
import {
  managedLabels,
  reapOrphanResources,
  type ReapOptions,
} from "./reaper.js";

// ---------------------------------------------------------------------------
// Stream framing
// ---------------------------------------------------------------------------

export type DockerStreamName = "stdin" | "stdout" | "stderr";

export interface DockerFrame {
  readonly stream: DockerStreamName;
  readonly payload: Buffer;
}

const FRAME_HEADER_SIZE = 8;
const STREAM_NAMES: readonly DockerStreamName[] = ["stdin", "stdout", "stderr"];

/**
 * Incremental decoder for Docker's multiplexed stream format.
 *
 * When a container or exec is created with Tty=false, the attach socket
 * carries framed data:
 *
 *     byte 0      stream type: 0 stdin, 1 stdout, 2 stderr
 *     bytes 1-3   zero padding
 *     bytes 4-7   payload length, uint32 big-endian
 *     bytes 8..   payload
 *
 * The classic bug is assuming one socket chunk is one frame. It is not: a
 * header can straddle two chunks, one chunk can hold six frames, and a large
 * payload arrives in pieces. The only correct approach is a running buffer
 * that emits a frame exactly when the full header *and* the full payload are
 * present. Everything else turns a long `npm install` log into stderr noise
 * interleaved into stdout at random offsets.
 *
 * Deliberately a class with no I/O: it can be tested by feeding it the same
 * bytes split at every possible boundary.
 */
export class DockerFrameDemuxer {
  #buffer: Buffer = Buffer.alloc(0);

  /** Feed bytes in; get back whichever frames are now complete. */
  push(chunk: Buffer): DockerFrame[] {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

    const frames: DockerFrame[] = [];
    let offset = 0;

    for (;;) {
      if (this.#buffer.length - offset < FRAME_HEADER_SIZE) break;
      const length = this.#buffer.readUInt32BE(offset + 4);
      const end = offset + FRAME_HEADER_SIZE + length;
      if (this.#buffer.length < end) break; // payload still in flight

      const type = this.#buffer[offset] ?? 0;
      frames.push({
        stream: STREAM_NAMES[type] ?? "stdout",
        // subarray is a view; copy so retaining a frame does not retain the
        // whole accumulated buffer.
        payload: Buffer.from(this.#buffer.subarray(offset + FRAME_HEADER_SIZE, end)),
      });
      offset = end;
    }

    this.#buffer = offset === 0 ? this.#buffer : this.#buffer.subarray(offset);
    return frames;
  }

  /** Bytes held back awaiting the rest of a frame. Non-zero at EOF = truncation. */
  get pendingBytes(): number {
    return this.#buffer.length;
  }
}

/** Convenience for whole buffers: decode and split by stream. */
export function demuxDockerStream(data: Buffer): { stdout: string; stderr: string } {
  const demuxer = new DockerFrameDemuxer();
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  for (const frame of demuxer.push(data)) {
    if (frame.stream === "stderr") stderr.push(frame.payload);
    else if (frame.stream === "stdout") stdout.push(frame.payload);
  }
  return {
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}

/**
 * Turns an arbitrary byte stream into whole lines.
 *
 * The log contract is line-oriented, and a browser rendering half a line then
 * the other half three seconds later looks broken. Holds the trailing partial
 * line until a newline arrives or flush() is called.
 */
export class LineAssembler {
  #partial = "";

  push(chunk: Buffer | string): string[] {
    const text = this.#partial + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    const pieces = text.split("\n");
    // The last piece has no newline after it; it may be a partial line.
    this.#partial = pieces.pop() ?? "";
    return pieces.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  }

  /** Emit whatever is left, if anything. Call at EOF. */
  flush(): string | null {
    if (this.#partial.length === 0) return null;
    const line = this.#partial;
    this.#partial = "";
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  }
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export interface LimitMappingOptions {
  /**
   * Emit StorageOpt to cap the container's writable layer.
   *
   * Off by default because Docker only honours it on overlay2 backed by XFS
   * with pquota enabled; on the far more common overlay2-on-ext4 the daemon
   * rejects container creation outright. Turning it on is a deployment
   * decision about the host's filesystem, not something this layer can detect.
   */
  readonly diskQuota?: boolean;
  /** Ceiling on processes, to blunt fork bombs. */
  readonly pidsLimit?: number;
}

/** Docker's floor for --memory. Below this the daemon refuses the container. */
const MIN_MEMORY_MB = 6;
const BYTES_PER_MB = 1024 * 1024;
const NANO_PER_CPU = 1_000_000_000;

/**
 * SandboxLimits -> dockerode HostConfig fields.
 *
 * Pure, and the single place where "1.5 CPUs" becomes a number Docker accepts.
 */
export function hostConfigForLimits(
  limits: SandboxLimits,
  options: LimitMappingOptions = {},
): Dockerode.HostConfig {
  if (!(limits.cpus > 0)) {
    throw new RangeError(`sandbox limits: cpus must be > 0, got ${limits.cpus}`);
  }
  if (limits.memoryMb < MIN_MEMORY_MB) {
    throw new RangeError(
      `sandbox limits: memoryMb must be >= ${MIN_MEMORY_MB}, got ${limits.memoryMb}`,
    );
  }
  if (limits.maxLifetimeSec <= 0 || limits.idleTimeoutSec <= 0) {
    throw new RangeError("sandbox limits: maxLifetimeSec and idleTimeoutSec must be > 0");
  }

  const memoryBytes = Math.floor(limits.memoryMb) * BYTES_PER_MB;

  const hostConfig: Dockerode.HostConfig = {
    // NanoCpus is a hard quota (cfs_quota_us derived), not a share. 1.5 CPUs
    // means 1.5 CPUs even on an idle host — which is what we want, because a
    // run that is fast only when the box is empty produces timeouts that look
    // like agent bugs.
    NanoCpus: Math.round(limits.cpus * NANO_PER_CPU),
    Memory: memoryBytes,
    // MemorySwap === Memory disables swap for the container. Without this a
    // memory-limited container silently swaps instead of being OOM-killed, and
    // the "limit" becomes a latency cliff rather than a limit.
    MemorySwap: memoryBytes,
    OomKillDisable: false,
    PidsLimit: options.pidsLimit ?? 512,
    // docker-init as PID 1 reaps the orphans left by killed execs.
    Init: true,
    // The agent writes to the mounted volume, never to the image layers.
    ReadonlyRootfs: false,
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges:true"],
  };

  if (options.diskQuota === true) {
    hostConfig.StorageOpt = { size: `${Math.floor(limits.diskMb)}m` };
  }

  return hostConfig;
}

/**
 * NOT ENFORCED: limits.diskMb, unless `diskQuota` is on and the host's storage
 * driver supports it (see LimitMappingOptions). On a default host the working
 * volume can grow until the host disk fills. The mitigations that do work
 * without a storage-driver change are a host-level filesystem quota on
 * /var/lib/docker/volumes, or mounting the workdir as a sized tmpfs — both
 * deployment choices, recorded here so the gap is visible rather than assumed
 * closed.
 */
export const DISK_LIMIT_CAVEAT =
  "diskMb is advisory unless the host storage driver supports StorageOpt quotas";

// ---------------------------------------------------------------------------
// Network policy
// ---------------------------------------------------------------------------

/**
 * How allowlisted egress is actually implemented, when it is.
 *
 * Docker on its own cannot filter outbound traffic by hostname. It can put a
 * container on a network or keep it off one; that is the whole vocabulary.
 * Per-host egress control therefore needs one of:
 *
 *   (a) iptables/nftables rules on the host, owning the container's chain, or
 *   (b) a forward proxy the container is forced through because it has no
 *       other route off its network.
 *
 * (b) is what this supports, and only when `networkIsInternal` is true. A
 * Docker network created with `--internal` has no gateway to the outside, so a
 * container on it can reach exactly the other containers on that network — the
 * proxy — and nothing else. That is real enforcement, done by the kernel, and
 * it does not care whether the process inside honours HTTP_PROXY.
 *
 * On a non-internal network the proxy env vars are a *request*, not a control:
 * any process that opens a raw socket ignores them.
 */
export interface AllowlistEgress {
  /** A Docker network the sandbox joins, which the proxy also sits on. */
  readonly networkName: string;
  /** Reachable from that network, e.g. "http://egress-proxy:3128". */
  readonly proxyUrl: string;
  /**
   * True only if `networkName` was created with `--internal`. This is the flag
   * that decides whether the policy is enforced or merely requested, so it is
   * the caller's job to be honest about it; nothing here can verify it cheaply.
   */
  readonly networkIsInternal: boolean;
}

export interface NetworkResolution {
  /** HostConfig.NetworkMode. */
  readonly networkMode: string;
  /** Extra environment the policy implies. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * True when the kernel/daemon enforces the policy, false when it depends on
   * cooperation from the process inside the sandbox. Propagate it; a run under
   * an unenforced allowlist should not be told it was sandboxed.
   */
  readonly enforced: boolean;
  /** Human-readable description of what was actually applied. */
  readonly note: string;
}

export interface NetworkPolicyOptions {
  readonly egress?: AllowlistEgress;
  /**
   * Permit an allowlist policy to degrade to open egress with proxy env vars
   * only. Default false: an unenforceable allowlist fails the run instead of
   * quietly becoming "open". Silent downgrade is the failure mode worth
   * designing against, because it looks exactly like success.
   */
  readonly allowUnenforcedAllowlist?: boolean;
  /** Network used for mode "open". The default bridge unless overridden. */
  readonly openNetworkName?: string;
}

/**
 * NetworkPolicy -> the Docker settings that implement it.
 *
 * Pure, and it throws rather than returning something misleading.
 */
export function resolveNetworkPolicy(
  policy: NetworkPolicy,
  options: NetworkPolicyOptions = {},
): NetworkResolution {
  switch (policy.mode) {
    case "none":
      // Fully enforced by the daemon: the container gets a loopback interface
      // and nothing else. This is the default and the posture the agent phase
      // of a run should be in.
      return {
        networkMode: "none",
        env: {},
        enforced: true,
        note: "no network interfaces beyond loopback",
      };

    case "open":
      return {
        networkMode: options.openNetworkName ?? "bridge",
        env: {},
        enforced: true,
        note: "unrestricted egress (development only)",
      };

    case "allowlist": {
      const hosts = policy.hosts.join(",");
      const egress = options.egress;

      if (egress === undefined) {
        if (options.allowUnenforcedAllowlist !== true) {
          throw new Error(
            "network policy 'allowlist' requires an egress proxy (DockerSandboxProviderOptions.egress). " +
              "Docker cannot filter egress by host on its own. Pass allowUnenforcedAllowlist: true to " +
              "accept open egress with advisory proxy hints instead, and know that it is not enforced.",
          );
        }
        return {
          networkMode: options.openNetworkName ?? "bridge",
          env: { CLOUD_AGENT_ALLOWED_HOSTS: hosts },
          enforced: false,
          // Spelled out so it reads this way in a log line, unmistakably.
          note: "ALLOWLIST NOT ENFORCED: no egress proxy configured; egress is open",
        };
      }

      return {
        networkMode: egress.networkName,
        env: {
          HTTP_PROXY: egress.proxyUrl,
          HTTPS_PROXY: egress.proxyUrl,
          http_proxy: egress.proxyUrl,
          https_proxy: egress.proxyUrl,
          // Loopback must bypass the proxy or in-sandbox services break.
          NO_PROXY: "localhost,127.0.0.1,::1",
          no_proxy: "localhost,127.0.0.1,::1",
          CLOUD_AGENT_ALLOWED_HOSTS: hosts,
        },
        enforced: egress.networkIsInternal,
        note: egress.networkIsInternal
          ? `egress restricted to ${egress.proxyUrl} on internal network ${egress.networkName}; ` +
            `the host allowlist itself is enforced by that proxy's configuration, not by this layer`
          : `ALLOWLIST NOT ENFORCED: network ${egress.networkName} is not --internal, so a process ` +
            `that ignores HTTP_PROXY can still reach the internet directly`,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Shell quoting
// ---------------------------------------------------------------------------

/**
 * Wrap a string so a POSIX shell sees it as one literal argument.
 *
 * Needed because exec() takes a command *string* while the deadline wrapper
 * needs to pass it through `timeout ... /bin/bash -c <command>`. Single quotes
 * suppress every expansion; the only character that needs care is the single
 * quote itself, which ends the literal and is re-introduced escaped.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Record<string,string> -> Docker's KEY=VALUE array. */
export function toEnvArray(env: Readonly<Record<string, string>>): string[] {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`);
}

/**
 * Build the argv for one exec.
 *
 * The per-command deadline is enforced *inside* the container with coreutils
 * `timeout`, not only by a host-side timer, because a host-side timer can only
 * stop reading the stream — it cannot stop the process. A `while true` loop
 * left running after a "timeout" keeps burning the run's CPU quota for the
 * rest of the sandbox's life. `timeout -k` sends TERM, then KILL, so the
 * process actually dies. Exit code 124 is `timeout`'s "deadline expired".
 */
export const TIMEOUT_EXIT_CODE = 124;

export function buildExecCommand(command: string, timeoutSec?: number): string[] {
  if (timeoutSec === undefined || timeoutSec <= 0) {
    return ["/bin/bash", "-c", command];
  }
  const inner = `/bin/bash -c ${shellQuote(command)}`;
  // `exec` so `timeout` replaces the outer shell and signals reach the right
  // process instead of a shell that is merely waiting on it.
  return ["/bin/bash", "-c", `exec timeout -k 5s ${Math.ceil(timeoutSec)}s ${inner}`];
}

// ---------------------------------------------------------------------------
// Log fan-out
// ---------------------------------------------------------------------------

const LOG_BACKLOG_LINES = 1000;

/**
 * Fans sandbox output out to every caller of logs().
 *
 * Note what "the container's output" means here. PID 1 is `sleep infinity` and
 * says nothing, so `docker logs` alone would stream silence forever. The real
 * output of a sandbox is the output of its execs, so every exec tees its
 * demultiplexed stdout and stderr into this hub, and the container's own log
 * stream is merged in as well to catch anything PID 1 or the daemon emits.
 *
 * A bounded backlog is replayed to late subscribers: a browser that connects
 * two seconds after the run starts should not see an empty pane.
 */
class LogHub {
  readonly #backlog: string[] = [];
  readonly #subscribers = new Set<PassThrough>();
  #closed = false;

  write(line: string): void {
    if (this.#closed) return;
    this.#backlog.push(line);
    if (this.#backlog.length > LOG_BACKLOG_LINES) this.#backlog.shift();
    for (const subscriber of this.#subscribers) subscriber.write(`${line}\n`);
  }

  subscribe(): Readable {
    const stream = new PassThrough({ encoding: "utf8" });
    for (const line of this.#backlog) stream.write(`${line}\n`);
    if (this.#closed) {
      stream.end();
      return stream;
    }
    this.#subscribers.add(stream);
    // A consumer that walks away must not keep the sandbox writing into a
    // buffer nobody drains.
    stream.on("close", () => this.#subscribers.delete(stream));
    return stream;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const subscriber of this.#subscribers) subscriber.end();
    this.#subscribers.clear();
  }
}

// ---------------------------------------------------------------------------
// The sandbox
// ---------------------------------------------------------------------------

/**
 * `Sandbox` plus the ability to change network posture mid-run.
 *
 * The run lifecycle this is built for (the same one Codex's cloud tasks use)
 * is: network ON to clone, network OFF for the entire agent phase, network ON
 * again only to push. The agent phase is where untrusted model output executes,
 * and it is exactly the phase that needs no egress — the repository is already
 * on disk and the model is reached from the control plane, not from inside.
 *
 * This is deliberately NOT added to src/types.ts: `Sandbox` is the contract
 * every provider must meet, and E2B has no equivalent. It is an extra
 * capability of the Docker implementation, discovered through this interface.
 */
export interface MutableNetworkSandbox extends Sandbox {
  setNetworkPolicy(policy: NetworkPolicy): Promise<void>;
  /** What the last applied policy actually enforces. */
  readonly networkResolution: NetworkResolution;
}

interface SandboxContext {
  readonly docker: Dockerode;
  readonly container: Dockerode.Container;
  readonly volumeName: string;
  readonly spec: SandboxSpec;
  readonly resolution: NetworkResolution;
  readonly networkOptions: NetworkPolicyOptions;
  readonly defaultExecTimeoutSec: number;
  readonly logger: (message: string) => void;
  readonly onDisposed: (sandbox: DockerSandbox) => void;
}

class DockerSandbox implements MutableNetworkSandbox {
  readonly id: string;
  readonly runId: string;

  readonly #ctx: SandboxContext;
  readonly #logs = new LogHub();

  #resolution: NetworkResolution;
  #disposal: Promise<void> | null = null;
  #disposed = false;
  #lifetimeTimer: NodeJS.Timeout | null = null;
  #idleTimer: NodeJS.Timeout | null = null;
  #containerLogStream: NodeJS.ReadableStream | null = null;
  #inFlightExecs = 0;

  constructor(ctx: SandboxContext) {
    this.#ctx = ctx;
    this.id = ctx.container.id;
    this.runId = ctx.spec.runId;
    this.#resolution = ctx.resolution;
  }

  get networkResolution(): NetworkResolution {
    return this.#resolution;
  }

  // --- deadlines ------------------------------------------------------------

  /**
   * Arm both deadlines.
   *
   * These timers are intentionally NOT unref()'d. An unref'd timer lets the
   * process exit with a live container behind it, which is the orphan bug
   * wearing a different hat; while a sandbox is alive, this process has work
   * to do and should stay up to do it.
   *
   * They still cannot be the only defence — a SIGKILL takes them with it —
   * which is why the reaper exists and why maxLifetimeSec is also recorded on
   * the container as a label for an out-of-process sweep to act on.
   */
  armDeadlines(): void {
    const { limits } = this.#ctx.spec;

    this.#lifetimeTimer = setTimeout(() => {
      this.#log(`sandbox: max lifetime of ${limits.maxLifetimeSec}s reached, destroying`);
      void this.dispose();
    }, limits.maxLifetimeSec * 1000);

    this.touchIdle();
  }

  /** Restart the idle countdown. Called around every exec. */
  touchIdle(): void {
    if (this.#disposed) return;
    const idleSec = this.#ctx.spec.limits.idleTimeoutSec;
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      // A command that runs for longer than idleTimeoutSec is not idle. Only
      // the absence of in-flight work counts.
      if (this.#inFlightExecs > 0) {
        this.touchIdle();
        return;
      }
      this.#log(`sandbox: idle for ${idleSec}s, destroying`);
      void this.dispose();
    }, idleSec * 1000);
  }

  // --- exec -----------------------------------------------------------------

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    this.#assertAlive();

    const timeoutSec = options?.timeoutSec ?? this.#ctx.defaultExecTimeoutSec;
    const env = { ...this.#ctx.spec.env, ...this.#resolution.env, ...(options?.env ?? {}) };

    this.#inFlightExecs += 1;
    this.touchIdle();
    try {
      return await this.#execOnce(command, options?.cwd, timeoutSec, env);
    } finally {
      this.#inFlightExecs -= 1;
      // Reset the idle clock on completion too, so a long command does not
      // leave the sandbox one tick from death the moment it returns.
      this.touchIdle();
    }
  }

  async #execOnce(
    command: string,
    cwd: string | undefined,
    timeoutSec: number,
    env: Readonly<Record<string, string>>,
  ): Promise<ExecResult> {
    const exec = await this.#ctx.container.exec({
      Cmd: buildExecCommand(command, timeoutSec),
      AttachStdout: true,
      AttachStderr: true,
      // Tty MUST stay false. With a TTY, Docker merges stdout and stderr onto
      // one unframed stream and the ExecResult's separation becomes a lie.
      Tty: false,
      WorkingDir: cwd ?? this.#ctx.spec.workdir,
      Env: toEnvArray(env),
      User: `${SANDBOX_UID}:${SANDBOX_GID}`,
    });

    const stream = await exec.start({ hijack: true, stdin: false });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const demuxer = new DockerFrameDemuxer();
    const outLines = new LineAssembler();
    const errLines = new LineAssembler();

    let hostTimedOut = false;
    // Backstop only. `timeout` inside the container is what actually kills the
    // process; this fires a few seconds later and exists for the case where
    // the exec stream itself wedges (a hijacked socket that never ends), so
    // that exec() cannot hang a run forever.
    const backstopMs = (Math.ceil(timeoutSec) + 10) * 1000;
    const backstop =
      timeoutSec > 0
        ? setTimeout(() => {
            hostTimedOut = true;
            stream.destroy();
          }, backstopMs)
        : null;

    try {
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => {
          for (const frame of demuxer.push(chunk)) {
            if (frame.stream === "stderr") {
              stderr.push(frame.payload);
              for (const line of errLines.push(frame.payload)) this.#log(line);
            } else {
              stdout.push(frame.payload);
              for (const line of outLines.push(frame.payload)) this.#log(line);
            }
          }
        });
        stream.on("end", resolve);
        stream.on("close", resolve);
        stream.on("error", (error: Error) => {
          // A destroy() we caused is an expected end, not a failure.
          if (hostTimedOut) resolve();
          else reject(error);
        });
      });
    } finally {
      if (backstop) clearTimeout(backstop);
      for (const rest of [outLines.flush(), errLines.flush()]) {
        if (rest !== null) this.#log(rest);
      }
    }

    if (demuxer.pendingBytes > 0) {
      this.#log(
        `sandbox: exec stream ended mid-frame with ${demuxer.pendingBytes} byte(s) buffered; output may be truncated`,
      );
    }

    // Inspect after the stream closes: before that, ExitCode is null because
    // the process is still running.
    let exitCode = hostTimedOut ? TIMEOUT_EXIT_CODE : 0;
    try {
      const info = await exec.inspect();
      if (typeof info.ExitCode === "number") exitCode = info.ExitCode;
    } catch (error) {
      // The container can disappear under us (lifetime deadline, reaper, OOM).
      // Report a failure rather than throwing, so the caller still gets the
      // output that was captured.
      if (!isNotFound(error)) throw error;
      exitCode = exitCode === 0 ? 137 : exitCode;
    }

    return {
      exitCode,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      timedOut: hostTimedOut || exitCode === TIMEOUT_EXIT_CODE,
    };
  }

  /**
   * Create-time check: is the mounted workdir a directory the sandbox user can
   * write into and traverse?
   *
   * Runs through #execOnce rather than exec() so it neither trips the
   * disposed-check nor arms idle timers on a sandbox that is still being
   * built, and from "/" because a workdir that does not exist would make the
   * exec itself fail with a less useful error than the probe's.
   */
  probeWorkdir(): Promise<ExecResult> {
    const dir = shellQuote(this.#ctx.spec.workdir);
    return this.#execOnce(
      `test -d ${dir} && test -w ${dir} && test -x ${dir}`,
      "/",
      10,
      {},
    );
  }

  // --- logs -----------------------------------------------------------------

  logs(): Readable {
    return this.#logs.subscribe();
  }

  /**
   * Merge the container's own log stream into the hub.
   *
   * Kicked off once at create. Failures are logged and swallowed: losing PID
   * 1's (empty) output must not fail a run, and exec output — the part that
   * matters — reaches the hub by a separate path.
   */
  attachContainerLogs(): void {
    void (async () => {
      try {
        const stream = await this.#ctx.container.logs({
          follow: true,
          stdout: true,
          stderr: true,
          since: 0,
        });
        this.#containerLogStream = stream;

        const demuxer = new DockerFrameDemuxer();
        const lines = new LineAssembler();
        stream.on("data", (chunk: Buffer) => {
          for (const frame of demuxer.push(chunk)) {
            for (const line of lines.push(frame.payload)) this.#log(line);
          }
        });
        stream.on("error", () => {
          /* container went away; dispose() handles the rest */
        });
        stream.on("end", () => {
          const rest = lines.flush();
          if (rest !== null) this.#log(rest);
        });
      } catch (error) {
        this.#log(`sandbox: could not attach to container logs (${describe(error)})`);
      }
    })();
  }

  // --- files ----------------------------------------------------------------

  /**
   * Write a file through PUT /containers/{id}/archive.
   *
   * Chosen over `exec("cat > file")` because it is binary-safe, needs no
   * quoting of the contents (a heredoc with the file's own delimiter inside it
   * is a real failure), and sets ownership atomically. The uid/gid are set to
   * the sandbox user so the agent, which is not root, can edit what we wrote.
   *
   * Requirement: the parent directory must already exist — the archive API
   * does not create intermediate directories. mkdir -p first, via exec, when
   * writing somewhere new.
   */
  async writeFile(path: string, contents: string): Promise<void> {
    this.#assertAlive();
    this.touchIdle();

    const archive = tarArchive([
      {
        name: normalizeTarName(path),
        contents: Buffer.from(contents, "utf8"),
        mode: 0o644,
        uid: SANDBOX_UID,
        gid: SANDBOX_GID,
      },
    ]);

    // Entry names are relative to this extraction root; using "/" with an
    // absolute-path-minus-slash entry name places the file exactly where asked.
    await this.#ctx.container.putArchive(archive, { path: "/" });
  }

  /** Read a file through GET /containers/{id}/archive. */
  async readFile(path: string): Promise<string> {
    this.#assertAlive();
    this.touchIdle();

    let stream: NodeJS.ReadableStream;
    try {
      stream = await this.#ctx.container.getArchive({ path });
    } catch (error) {
      if (isNotFound(error)) throw new Error(`sandbox: no such file: ${path}`);
      throw error;
    }

    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", resolve);
      stream.on("error", reject);
    });

    const entries = untarEntries(Buffer.concat(chunks));
    const first = entries[0];
    if (first === undefined) {
      // A directory path yields an archive of entries we skip, or nothing.
      throw new Error(`sandbox: ${path} is not a regular file`);
    }
    return first.contents.toString("utf8");
  }

  // --- network --------------------------------------------------------------

  /**
   * Change network posture on a live sandbox.
   *
   * Implemented with network connect/disconnect because that is the only
   * runtime lever Docker gives: HostConfig.NetworkMode is fixed at create.
   *
   * Going to "none" means disconnecting from every network the container is
   * attached to, leaving it with loopback only. Note the asymmetry with
   * create-time: Docker refuses an explicit `connect` to the reserved `none`
   * network, so "none" at runtime is the absence of connections rather than a
   * connection to a null network. The effect is identical — no interface, no
   * route, enforced by the kernel.
   *
   * Going back to "open" or "allowlist" connects to the relevant network, and
   * this is where the asymmetry bites a second time. A container created with
   * NetworkMode "none" is genuinely *attached* to the reserved `none` network,
   * and Docker refuses to add a second network while it is:
   *
   *     container cannot be connected to multiple networks with one of the
   *     networks in private (none) mode
   *
   * So `none` must be disconnected before the real network is connected, not
   * skipped as "not a real attachment". Skipping it broke the clone -> lock
   * down -> push lifecycle on the very first transition of every run, which is
   * the only lifecycle this provider is built for.
   *
   * The reverse direction keeps the `none` attachment if it is still there:
   * nothing can be connected to `none` after the fact, and a container with no
   * network attachments at all is already loopback-only.
   */
  async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    this.#assertAlive();
    const next = resolveNetworkPolicy(policy, this.#ctx.networkOptions);

    const info = await this.#ctx.container.inspect();
    const attached = Object.keys(info.NetworkSettings.Networks ?? {});

    for (const name of attached) {
      if (policy.mode !== "none" && name === next.networkMode) continue; // already right
      // Keep `none` only when `none` is where we are heading; it is the one
      // attachment that cannot be re-established afterwards.
      if (policy.mode === "none" && name === "none") continue;
      try {
        await this.#ctx.docker.getNetwork(name).disconnect({
          Container: this.id,
          Force: true,
        });
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }

    if (policy.mode !== "none" && !attached.includes(next.networkMode)) {
      await this.#ctx.docker.getNetwork(next.networkMode).connect({ Container: this.id });
    }

    this.#resolution = next;
    this.#log(`sandbox: network policy -> ${policy.mode} (${next.note})`);
    if (!next.enforced) {
      this.#ctx.logger(`sandbox ${short(this.id)}: ${next.note}`);
    }
  }

  // --- teardown -------------------------------------------------------------

  /**
   * Idempotent teardown.
   *
   * Memoised so concurrent callers (the lifetime timer and the run lifecycle
   * racing each other is the normal case, not an edge case) share one
   * teardown. On failure the memo is cleared so a retry is possible, which is
   * why this is not a plain `#disposed` boolean.
   */
  dispose(): Promise<void> {
    this.#disposal ??= this.#teardown().catch((error: unknown) => {
      this.#disposal = null;
      throw error;
    });
    return this.#disposal;
  }

  async #teardown(): Promise<void> {
    // Flip the flag first: anything racing in behind us gets a clear error
    // rather than operating on a half-removed container.
    this.#disposed = true;

    if (this.#lifetimeTimer) clearTimeout(this.#lifetimeTimer);
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#lifetimeTimer = null;
    this.#idleTimer = null;

    // Destroy the follow stream before removing the container, or the socket
    // errors on its own and the handler noise outlives the sandbox.
    this.#containerLogStream?.removeAllListeners?.("data");
    (this.#containerLogStream as { destroy?: () => void } | null)?.destroy?.();
    this.#containerLogStream = null;

    this.#logs.close();

    const problems: string[] = [];

    // force: do not wait for a graceful stop; this path runs when something
    // already went wrong. v: sweep anonymous volumes the image may declare.
    try {
      await this.#ctx.container.remove({ force: true, v: true });
    } catch (error) {
      // Already gone is the desired state. "Safe on an already-dead sandbox"
      // is this line.
      if (!isNotFound(error)) problems.push(`container: ${describe(error)}`);
    }

    // The named working volume survives container removal and must be removed
    // explicitly. A 409 means the daemon has not finished detaching it yet, so
    // retry briefly rather than leaking it.
    try {
      await removeVolumeWithRetry(this.#ctx.docker, this.#ctx.volumeName);
    } catch (error) {
      problems.push(`volume ${this.#ctx.volumeName}: ${describe(error)}`);
    }

    this.#ctx.onDisposed(this);

    if (problems.length > 0) {
      // Surfaced, not swallowed: the reaper is the backstop, but a dispose()
      // that silently fails is how a host fills up over a week.
      throw new Error(`sandbox ${short(this.id)} did not fully clean up: ${problems.join("; ")}`);
    }
  }

  #assertAlive(): void {
    if (this.#disposed) {
      throw new Error(`sandbox ${short(this.id)} (run ${this.runId}) has been disposed`);
    }
  }

  #log(line: string): void {
    this.#logs.write(line);
  }
}

async function removeVolumeWithRetry(
  docker: Dockerode,
  name: string,
  attempts = 5,
): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await docker.getVolume(name).remove({ force: true });
      return;
    } catch (error) {
      if (isNotFound(error)) return;
      if (attempt === attempts) throw error;
      await delay(200 * attempt);
    }
  }
}

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

export interface DockerSandboxProviderOptions {
  /** Inject a configured client, or a fake, in tests. */
  readonly docker?: Dockerode;
  /** Overrides SandboxSpec.image when the spec leaves it blank. */
  readonly defaultImage?: string;
  /** Build the sandbox image on first use if it is missing. Default true. */
  readonly buildImageIfMissing?: boolean;
  readonly egress?: AllowlistEgress;
  readonly allowUnenforcedAllowlist?: boolean;
  readonly openNetworkName?: string;
  /** See LimitMappingOptions.diskQuota. */
  readonly diskQuota?: boolean;
  readonly pidsLimit?: number;
  /** Applied when ExecOptions.timeoutSec is absent. */
  readonly defaultExecTimeoutSec?: number;
  /** Passed to reapOrphans(). Supply the run store on a shared host. */
  readonly isRunActive?: (runId: string) => boolean | Promise<boolean>;
  readonly logger?: (message: string) => void;
}

const DEFAULT_EXEC_TIMEOUT_SEC = 600;

export class DockerSandboxProvider implements SandboxProvider {
  readonly name = "docker" as const;

  readonly #docker: Dockerode;
  readonly #options: DockerSandboxProviderOptions;
  readonly #logger: (message: string) => void;
  /** Live sandboxes this process owns. Protected from its own reaper. */
  readonly #live = new Map<string, DockerSandbox>();
  readonly #volumesInUse = new Set<string>();

  constructor(options: DockerSandboxProviderOptions = {}) {
    this.#options = options;
    // No arguments means the local daemon via /var/run/docker.sock, which is
    // the single-EC2-host deployment this project targets.
    this.#docker = options.docker ?? new Dockerode();
    this.#logger = options.logger ?? (() => {});
  }

  /**
   * Create and start a sandbox.
   *
   * Every resource is registered the moment it exists, and a failure anywhere
   * below unwinds all of them. The alternative — letting a throw escape
   * halfway through — leaks exactly the container the reaper was written to
   * catch, except at a moment when nobody is looking for it.
   */
  async create(spec: SandboxSpec): Promise<Sandbox> {
    const resolution = resolveNetworkPolicy(spec.network, {
      egress: this.#options.egress,
      allowUnenforcedAllowlist: this.#options.allowUnenforcedAllowlist,
      openNetworkName: this.#options.openNetworkName,
    });
    if (!resolution.enforced) {
      this.#logger(`run ${spec.runId}: ${resolution.note}`);
    }

    const image =
      spec.image.length > 0
        ? spec.image
        : (this.#options.defaultImage ?? DEFAULT_SANDBOX_IMAGE);

    if (this.#options.buildImageIfMissing !== false && image === DEFAULT_SANDBOX_IMAGE) {
      await ensureSandboxImage(this.#docker, {
        tag: image,
        onProgress: (line) => this.#logger(`image: ${line}`),
      });
    }

    const labels = managedLabels(spec.runId);
    const volumeName = `cloud-agent-${spec.runId}`;

    let volumeCreated = false;
    let container: Dockerode.Container | null = null;

    try {
      await this.#docker.createVolume({ Name: volumeName, Labels: labels });
      volumeCreated = true;
      this.#volumesInUse.add(volumeName);

      container = await this.#docker.createContainer({
        name: `cloud-agent-${spec.runId}`,
        Image: image,
        Labels: labels,
        // Env order matters: policy-derived values (proxy settings) must not be
        // silently overridden by a caller's env, so they go last.
        Env: toEnvArray({ ...spec.env, ...resolution.env }),
        WorkingDir: spec.workdir,
        // Non-root. Belt and braces with the image's USER directive, because a
        // spec.image override could ship a root default.
        User: `${SANDBOX_UID}:${SANDBOX_GID}`,
        Tty: false,
        AttachStdout: false,
        AttachStderr: false,
        HostConfig: {
          ...hostConfigForLimits(spec.limits, {
            diskQuota: this.#options.diskQuota,
            pidsLimit: this.#options.pidsLimit,
          }),
          NetworkMode: resolution.networkMode,
          // A named volume, not a bind mount: nothing on the host filesystem is
          // reachable from inside, and removal is one API call.
          Mounts: [
            {
              Type: "volume",
              Source: volumeName,
              Target: spec.workdir,
              ReadOnly: false,
            },
          ],
        },
      });

      await container.start();

      const sandbox = new DockerSandbox({
        docker: this.#docker,
        container,
        volumeName,
        spec,
        resolution,
        networkOptions: {
          egress: this.#options.egress,
          allowUnenforcedAllowlist: this.#options.allowUnenforcedAllowlist,
          openNetworkName: this.#options.openNetworkName,
        },
        defaultExecTimeoutSec: this.#options.defaultExecTimeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC,
        logger: this.#logger,
        onDisposed: (disposed) => {
          this.#live.delete(disposed.id);
          this.#volumesInUse.delete(volumeName);
        },
      });

      await this.#ensureWorkdirUsable(sandbox, spec, image, volumeName, labels);

      sandbox.attachContainerLogs();
      // Armed only once the sandbox is fully constructed, so a deadline can
      // never fire against a half-built object. The catch below covers the
      // window before this line.
      sandbox.armDeadlines();

      this.#live.set(sandbox.id, sandbox);
      return sandbox;
    } catch (error) {
      // The error path. Everything created above is removed before the error
      // propagates, because a failed create() that leaves a container behind
      // is indistinguishable from a crash and twice as annoying.
      if (container !== null) {
        await container.remove({ force: true, v: true }).catch(() => undefined);
      }
      if (volumeCreated) {
        await removeVolumeWithRetry(this.#docker, volumeName).catch(() => undefined);
        this.#volumesInUse.delete(volumeName);
      }
      throw error;
    }
  }

  /**
   * Make sure the mounted workdir is usable by the unprivileged sandbox user.
   *
   * WHY THIS IS NOT A `chown` INSIDE THE SANDBOX. The sandbox container is
   * hardened — uid 10001, `CapDrop: ALL`, `no-new-privileges` — so nothing
   * running in it, not even an exec as uid 0, holds CAP_CHOWN. A `chown` of
   * the freshly mounted volume there is not merely unnecessary, it can never
   * succeed, and failing it took every run down.
   *
   * THE MECHANISM THAT DOES WORK. When a named volume is empty and is mounted
   * over a directory that exists in the image, Docker seeds the volume from
   * that directory, copying its contents *and its ownership*. The sandbox
   * image creates /workspace owned by the sandbox user precisely so that the
   * volume comes up owned correctly with no privileged step anywhere. The
   * common path therefore needs no repair at all, only confirmation.
   *
   * THE FALLBACK. Seeding cannot help a workdir the image does not contain (a
   * caller-chosen `spec.workdir`, or a caller-supplied `spec.image`); Docker
   * creates the mount point root-owned and the agent cannot write to it. That
   * case is repaired from *outside* the sandbox, by a short-lived container
   * that holds the capability the sandbox deliberately does not, and which is
   * gone before any agent code runs. It is labelled, so a crash mid-repair
   * leaves something the reaper reclaims rather than a stray container.
   */
  async #ensureWorkdirUsable(
    sandbox: DockerSandbox,
    spec: SandboxSpec,
    image: string,
    volumeName: string,
    labels: Record<string, string>,
  ): Promise<void> {
    const first = await sandbox.probeWorkdir();
    if (first.exitCode === 0) return;

    this.#logger(
      `run ${spec.runId}: workdir ${spec.workdir} is not owned by the sandbox user ` +
        `(the image does not pre-create it, so Docker could not seed the volume); ` +
        `preparing the volume with a short-lived helper container`,
    );
    await prepareWorkdirVolume(this.#docker, {
      image,
      volumeName,
      workdir: spec.workdir,
      labels,
    });

    const second = await sandbox.probeWorkdir();
    if (second.exitCode === 0) return;
    throw new Error(
      `sandbox: workdir ${spec.workdir} is not usable by uid ${SANDBOX_UID} even after ` +
        `preparing the volume: ${(second.stderr || second.stdout).trim() || "probe failed"}`,
    );
  }

  /**
   * Boot-time reclamation. Returns the number of containers removed.
   *
   * Volumes are reclaimed in the same pass; the count is containers because
   * that is what the interface asks for and what maps to "runs that leaked".
   */
  async reapOrphans(): Promise<number> {
    const options: ReapOptions = {
      ...(this.#options.isRunActive ? { isRunActive: this.#options.isRunActive } : {}),
      protectedContainerIds: this.#live.keys(),
      protectedVolumeNames: this.#volumesInUse,
      logger: this.#logger,
    };
    const report = await reapOrphanResources(this.#docker, options);
    return report.containersReaped;
  }

  /**
   * Tear down every sandbox this process owns.
   *
   * Call it from SIGTERM/SIGINT handlers. It closes the common shutdown path
   * (a deploy, a `docker stop`); it cannot close SIGKILL or a host reset,
   * which is the reaper's job and the reason the reaper is not optional.
   */
  async disposeAll(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.#live.values()].map((sandbox) => sandbox.dispose()),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        this.#logger(`shutdown: ${describe(result.reason)}`);
      }
    }
  }

  /** Live sandbox count. For health endpoints and tests. */
  get liveCount(): number {
    return this.#live.size;
  }
}

interface PrepareVolumeOptions {
  readonly image: string;
  readonly volumeName: string;
  readonly workdir: string;
  readonly labels: Record<string, string>;
}

/** Where the helper sees the volume. Never the real workdir, which may be "/". */
const HELPER_MOUNT = "/mnt/cloud-agent-workdir";

/**
 * Create the workdir inside the volume and hand it to the sandbox user, from a
 * container that still has CAP_CHOWN.
 *
 * It is root and uncapped on purpose and that is safe for exactly one reason:
 * it runs no untrusted input. Its argv is fixed, its only mount is the empty
 * volume it is there to prepare, it has no network, and it is removed before
 * the sandbox is handed to a caller.
 */
async function prepareWorkdirVolume(
  docker: Dockerode,
  options: PrepareVolumeOptions,
): Promise<void> {
  const helper = await docker.createContainer({
    Image: options.image,
    Labels: options.labels,
    User: "0:0",
    // Clear any ENTRYPOINT a caller-supplied image may define, or Cmd below
    // becomes arguments to it instead of the command.
    Entrypoint: [],
    Cmd: [
      "/bin/sh",
      "-c",
      `mkdir -p ${shellQuote(HELPER_MOUNT)} && chown ${SANDBOX_UID}:${SANDBOX_GID} ${shellQuote(HELPER_MOUNT)}`,
    ],
    HostConfig: {
      NetworkMode: "none",
      Mounts: [
        { Type: "volume", Source: options.volumeName, Target: HELPER_MOUNT, ReadOnly: false },
      ],
    },
  });

  try {
    await helper.start();
    const status = (await helper.wait()) as { StatusCode?: number };
    if (status.StatusCode !== 0) {
      const logs = await helper
        .logs({ stdout: true, stderr: true })
        .then((data) => demuxDockerStream(Buffer.from(data as unknown as Buffer)))
        .catch(() => ({ stdout: "", stderr: "" }));
      throw new Error(
        `sandbox: could not prepare workdir ${options.workdir} in volume ${options.volumeName} ` +
          `(helper exited ${String(status.StatusCode)}): ${(logs.stderr || logs.stdout).trim()}`,
      );
    }
  } finally {
    await helper.remove({ force: true, v: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function short(id: string): string {
  return id.slice(0, 12);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
