/**
 * The sandbox seam.
 *
 * Everything above this layer depends on `SandboxProvider` from src/types.ts
 * and on `createSandboxProvider` here, and on nothing else in this directory.
 * That is the whole point: the week-1 E2B implementation and the week-3 Docker
 * one are interchangeable at this one function.
 */

import type { NetworkPolicy, SandboxLimits, SandboxProvider, SandboxSpec } from "../types.js";
import { DockerSandboxProvider, type DockerSandboxProviderOptions } from "./docker.js";
import { E2BSandboxProvider } from "./e2b.js";
import { DEFAULT_SANDBOX_IMAGE, SANDBOX_DEFAULT_WORKDIR } from "./image.js";

export {
  DockerFrameDemuxer,
  DockerSandboxProvider,
  LineAssembler,
  TIMEOUT_EXIT_CODE,
  buildExecCommand,
  demuxDockerStream,
  hostConfigForLimits,
  resolveNetworkPolicy,
  shellQuote,
  toEnvArray,
  type AllowlistEgress,
  type DockerSandboxProviderOptions,
  type MutableNetworkSandbox,
  type NetworkResolution,
} from "./docker.js";
export { E2BSandboxProvider } from "./e2b.js";
export {
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_DEFAULT_WORKDIR,
  SANDBOX_DOCKERFILE,
  SANDBOX_GID,
  SANDBOX_UID,
  ensureSandboxImage,
  tarArchive,
  untarEntries,
  type TarEntry,
} from "./image.js";
export {
  LABEL_MANAGED,
  LABEL_RUN_ID,
  managedLabels,
  parseSandboxLabels,
  reapOrphanResources,
  shouldReap,
  type ReapOptions,
  type ReapReport,
  type SandboxLabels,
} from "./reaper.js";

export type SandboxProviderName = SandboxProvider["name"];

/**
 * Pick an implementation by name.
 *
 * Intended caller: `createSandboxProvider(config.SANDBOX_PROVIDER)` once, at
 * boot, followed immediately by `await provider.reapOrphans()`. Reaping before
 * the first run is what turns a crash into a slow start instead of a leak.
 */
export function createSandboxProvider(
  name: SandboxProviderName,
  options: DockerSandboxProviderOptions = {},
): SandboxProvider {
  switch (name) {
    case "docker":
      return new DockerSandboxProvider(options);
    case "e2b":
      return new E2BSandboxProvider();
    default: {
      // `name` is `never` here; the cast is only so the message can name the
      // bad value when it arrives from config as an unchecked string.
      throw new Error(`unknown sandbox provider: ${String(name as string)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Spec construction
// ---------------------------------------------------------------------------

/**
 * Conservative defaults. Sized for "one agent run on a shared single host",
 * not for a build farm.
 */
export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  cpus: 2,
  memoryMb: 4096,
  diskMb: 10240,
  maxLifetimeSec: 60 * 60,
  idleTimeoutSec: 15 * 60,
};

/**
 * The default network posture is "none", and that is a decision, not an
 * oversight.
 *
 * The agent phase of a run executes model-authored commands against a
 * repository that is already on disk. It has no need to reach the internet:
 * the model is called from the control plane, not from inside the sandbox.
 * Open egress during that phase is pure downside — exfiltration of whatever
 * secrets the repo holds, dependency confusion, and an agent that can quietly
 * make the run non-reproducible.
 *
 * The intended lifecycle, which is also how OpenAI's Codex cloud tasks work:
 *
 *   1. create()                      network: "none"
 *   2. setNetworkPolicy({mode:"open"} or an allowlist) -> clone the repo
 *   3. setNetworkPolicy({mode:"none"})                 -> run the agent
 *   4. setNetworkPolicy(...) again                     -> push the branch
 *   5. dispose()
 *
 * Steps 2 and 4 are short, scoped and auditable. Step 3 is long and is where
 * the untrusted code runs. Opening egress for the whole run to save two API
 * calls trades the entire security story for convenience.
 */
export const DEFAULT_NETWORK_POLICY: NetworkPolicy = { mode: "none" };

export interface SandboxSpecInput {
  readonly runId: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly limits?: Partial<SandboxLimits>;
  /** Omit for the default: no network. Open egress must be asked for. */
  readonly network?: NetworkPolicy;
  readonly image?: string;
  readonly workdir?: string;
}

/** Build a SandboxSpec with safe defaults filled in. */
export function buildSandboxSpec(input: SandboxSpecInput): SandboxSpec {
  return {
    runId: input.runId,
    image: input.image ?? DEFAULT_SANDBOX_IMAGE,
    limits: { ...DEFAULT_SANDBOX_LIMITS, ...input.limits },
    network: input.network ?? DEFAULT_NETWORK_POLICY,
    env: input.env ?? {},
    workdir: input.workdir ?? SANDBOX_DEFAULT_WORKDIR,
  };
}
