/**
 * E2BSandboxProvider — a deliberate stub.
 *
 * The project plan runs on E2B in week 1 so the agent loop is unblocked, then
 * swaps in the Docker layer in week 3. The point of keeping this file is the
 * seam: `createSandboxProvider("e2b")` must resolve to something that compiles
 * and type-checks against `SandboxProvider`, so the swap stays a one-line
 * configuration change rather than a refactor, and so the interface keeps
 * being shaped by two implementations instead of one.
 *
 * What it is NOT: a soft fallback. Every method throws immediately and says
 * exactly what is missing. A provider that silently did nothing, or quietly
 * returned a Docker sandbox instead, would make a misconfigured deployment
 * look like a working one.
 *
 * To implement it:
 *   1. npm i @e2b/code-interpreter
 *   2. Map SandboxSpec -> Sandbox.create({ template, timeoutMs, envs }).
 *      Known gaps to decide on, not to paper over:
 *        - SandboxLimits.cpus / memoryMb / diskMb are template properties on
 *          E2B, not per-sandbox knobs. They are chosen when the template is
 *          built, so either build one template per size class or accept that
 *          the limits are advisory under this provider.
 *        - NetworkPolicy has no equivalent at all; E2B sandboxes have egress.
 *          "none" and "allowlist" cannot be honoured, so create() should
 *          refuse them rather than run a job less isolated than it asked for.
 *        - reapOrphans() maps to Sandbox.list() plus kill(), filtered by
 *          sandbox metadata carrying the run id — the same labelling idea as
 *          the Docker provider, under a different name.
 */

import type { Sandbox, SandboxProvider, SandboxSpec } from "../types.js";

const NOT_IMPLEMENTED =
  "E2BSandboxProvider is not implemented — install @e2b/code-interpreter and fill in " +
  "src/sandbox/e2b.ts, or use createSandboxProvider('docker').";

export class E2BSandboxProvider implements SandboxProvider {
  readonly name = "e2b" as const;

  create(_spec: SandboxSpec): Promise<Sandbox> {
    return Promise.reject(new Error(NOT_IMPLEMENTED));
  }

  reapOrphans(): Promise<number> {
    // Not "return 0". Reporting a clean sweep that never happened is the one
    // lie this layer cannot afford: the caller logs "0 orphans" and believes it.
    return Promise.reject(new Error(NOT_IMPLEMENTED));
  }
}
