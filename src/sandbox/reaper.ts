/**
 * Orphan reclamation.
 *
 * The problem this file exists for: the control plane process is not the
 * container's parent. Docker is. If the worker is SIGKILLed, redeployed, or
 * simply throws somewhere `dispose()` never gets reached, the container keeps
 * running, holding a CPU share and a volume, forever. On a single EC2 host
 * that is how you lose the box — and it is the bug the design document names
 * as the expected first one.
 *
 * The fix is to stop treating in-process bookkeeping as the source of truth.
 * Every container and volume this system creates carries two labels:
 *
 *     cloud-agent.managed = "true"      <- "this is ours, you may delete it"
 *     cloud-agent.run-id  = "<runId>"   <- "ask the run store if this is live"
 *
 * The labels live in the Docker daemon, which outlives the worker, so on boot
 * the worker can rebuild the truth by asking Docker what exists and asking the
 * run store which of those runs are still active. Anything managed whose run
 * is not active is garbage, whoever created it.
 *
 * Deliberate consequence: reapOrphans() with no `isRunActive` predicate treats
 * every run as dead and reaps everything managed. That is the correct default
 * for a boot-time sweep of a single-host deployment, and it is the wrong
 * default the moment a second worker shares the host — see ReapOptions.
 */

import type Dockerode from "dockerode";

import { isNotFound, statusCodeOf } from "./image.js";

// ---------------------------------------------------------------------------
// Labels — the contract between create() and the reaper
// ---------------------------------------------------------------------------

export const LABEL_MANAGED = "cloud-agent.managed";
export const LABEL_RUN_ID = "cloud-agent.run-id";
export const LABEL_CREATED_AT = "cloud-agent.created-at";
export const MANAGED_VALUE = "true";

/** The label set stamped onto every container and volume we create. */
export function managedLabels(
  runId: string,
  createdAt: Date = new Date(),
): Record<string, string> {
  if (runId.length === 0) {
    // An unlabelled run id makes the container unreapable-by-run and
    // indistinguishable from another run's. Fail at create, not at cleanup.
    throw new Error("managedLabels: runId must not be empty");
  }
  return {
    [LABEL_MANAGED]: MANAGED_VALUE,
    [LABEL_RUN_ID]: runId,
    [LABEL_CREATED_AT]: createdAt.toISOString(),
  };
}

export interface SandboxLabels {
  readonly managed: boolean;
  readonly runId: string | null;
  readonly createdAt: Date | null;
}

/**
 * Read our labels off whatever Docker handed back.
 *
 * Tolerant on purpose: labels come from an external daemon that may hold
 * containers written by an older version of this code, or by something else
 * entirely. Nothing here throws; an unreadable label means "not ours", which
 * is the safe answer because the caller's next move is deletion.
 */
export function parseSandboxLabels(
  labels: Readonly<Record<string, string | undefined>> | null | undefined,
): SandboxLabels {
  if (!labels) return { managed: false, runId: null, createdAt: null };

  const runId = labels[LABEL_RUN_ID];
  const createdAtRaw = labels[LABEL_CREATED_AT];
  const createdAt = createdAtRaw === undefined ? null : new Date(createdAtRaw);

  return {
    managed: labels[LABEL_MANAGED] === MANAGED_VALUE,
    runId: runId !== undefined && runId.length > 0 ? runId : null,
    createdAt: createdAt !== null && !Number.isNaN(createdAt.getTime()) ? createdAt : null,
  };
}

/** The `label=` filter that narrows a list call to our own resources. */
export function managedFilter(): { label: string[] } {
  return { label: [`${LABEL_MANAGED}=${MANAGED_VALUE}`] };
}

// ---------------------------------------------------------------------------
// The decision, as a pure function
// ---------------------------------------------------------------------------

export interface ReapDecisionInput {
  readonly labels: SandboxLabels;
  /** Docker id of the resource under consideration. */
  readonly id: string;
  /** Run ids a caller has confirmed are still live. */
  readonly activeRunIds: ReadonlySet<string>;
  /** Resources the current process owns and is actively using. */
  readonly protectedIds: ReadonlySet<string>;
}

/**
 * Should this resource be destroyed?
 *
 * Kept pure and separate from the Docker calls because this is the part with
 * the sharp edge: a wrong `true` deletes a running customer's work, a wrong
 * `false` leaks a container. It is the one piece of the reaper that can be
 * tested exhaustively without a daemon.
 */
export function shouldReap(input: ReapDecisionInput): boolean {
  // Never touch something we did not label. Other people run containers on
  // this host.
  if (!input.labels.managed) return false;

  // Never touch a live sandbox this process is holding. Covers the window
  // where a second worker boots and sweeps while we are mid-run.
  if (input.protectedIds.has(input.id)) return false;

  // A managed resource with no run id cannot be matched against the run store.
  // It is ours and unaccounted for, which is the definition of an orphan.
  if (input.labels.runId === null) return true;

  return !input.activeRunIds.has(input.labels.runId);
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

export interface ReapOptions {
  /**
   * Asked once per distinct run id found on the host.
   *
   * Supply the run store (`status` in queued/starting/cloning/running/pushing)
   * whenever more than one worker shares a Docker daemon. Omitting it means
   * "no run is active", which reaps every managed resource on the host — right
   * for a single-worker boot sweep, catastrophic for a shared host.
   */
  readonly isRunActive?: (runId: string) => boolean | Promise<boolean>;
  /** Container ids the caller is currently using. Never reaped. */
  readonly protectedContainerIds?: Iterable<string>;
  /** Volume names the caller is currently using. Never reaped. */
  readonly protectedVolumeNames?: Iterable<string>;
  /** Report what would be reaped without reaping it. */
  readonly dryRun?: boolean;
  readonly logger?: (message: string) => void;
}

export interface ReapReport {
  readonly containersReaped: number;
  readonly volumesReaped: number;
  /** Resources that matched but could not be removed, with the reason. */
  readonly failures: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}

/**
 * Full sweep: containers first, then volumes.
 *
 * Order matters. A volume still attached to a container cannot be removed
 * (Docker answers 409), so removing containers first turns most volumes into
 * removable garbage in the same pass instead of leaving them for the next boot.
 */
export async function reapOrphanResources(
  docker: Dockerode,
  options: ReapOptions = {},
): Promise<ReapReport> {
  const log = options.logger ?? (() => {});
  const protectedContainerIds = new Set(options.protectedContainerIds ?? []);
  const protectedVolumeNames = new Set(options.protectedVolumeNames ?? []);
  const failures: Array<{ id: string; reason: string }> = [];

  // One lookup per run id, not per resource: a run owns a container and a
  // volume, and the run store is likely a database.
  const activeRunIds = new Set<string>();
  const checked = new Set<string>();
  const resolveActive = async (runId: string | null): Promise<void> => {
    if (runId === null || checked.has(runId) || options.isRunActive === undefined) return;
    checked.add(runId);
    try {
      if (await options.isRunActive(runId)) activeRunIds.add(runId);
    } catch (error) {
      // The run store being down must not turn into mass deletion. Treat an
      // unanswerable question as "still active" and leave the resource alone;
      // the next boot sweep gets another go.
      activeRunIds.add(runId);
      log(`reaper: run store unreachable for run ${runId}, keeping its resources (${describe(error)})`);
    }
  };

  // --- containers -----------------------------------------------------------
  const containers = await docker.listContainers({ all: true, filters: managedFilter() });
  for (const info of containers) await resolveActive(parseSandboxLabels(info.Labels).runId);

  let containersReaped = 0;
  for (const info of containers) {
    const labels = parseSandboxLabels(info.Labels);
    if (!shouldReap({ labels, id: info.Id, activeRunIds, protectedIds: protectedContainerIds })) {
      continue;
    }
    log(`reaper: orphan container ${short(info.Id)} (run=${labels.runId ?? "unknown"}, state=${info.State})`);
    if (options.dryRun) {
      containersReaped += 1;
      continue;
    }
    try {
      // force: kill it if it is running. v: drop anonymous volumes; our named
      // working volume is handled below, because `v` does not remove named ones.
      await docker.getContainer(info.Id).remove({ force: true, v: true });
      containersReaped += 1;
    } catch (error) {
      // 404 means another sweep (or an autoremove) beat us to it. That is
      // success, not failure — the goal is absence, not authorship.
      if (isNotFound(error)) {
        containersReaped += 1;
        continue;
      }
      failures.push({ id: info.Id, reason: describe(error) });
    }
  }

  // --- volumes --------------------------------------------------------------
  const { Volumes: volumes } = await docker.listVolumes({ filters: managedFilter() });
  for (const info of volumes ?? []) await resolveActive(parseSandboxLabels(info.Labels).runId);

  let volumesReaped = 0;
  for (const info of volumes ?? []) {
    const labels = parseSandboxLabels(info.Labels);
    if (!shouldReap({ labels, id: info.Name, activeRunIds, protectedIds: protectedVolumeNames })) {
      continue;
    }
    log(`reaper: orphan volume ${info.Name} (run=${labels.runId ?? "unknown"})`);
    if (options.dryRun) {
      volumesReaped += 1;
      continue;
    }
    try {
      await docker.getVolume(info.Name).remove({ force: true });
      volumesReaped += 1;
    } catch (error) {
      if (isNotFound(error)) {
        volumesReaped += 1;
        continue;
      }
      // 409: still attached to a container we chose not to reap. Correct
      // outcome, not an error worth alarming on.
      if (statusCodeOf(error) === 409) continue;
      failures.push({ id: info.Name, reason: describe(error) });
    }
  }

  if (failures.length > 0) {
    log(`reaper: ${failures.length} resource(s) could not be removed; they will be retried on the next sweep`);
  }
  log(`reaper: reclaimed ${containersReaped} container(s) and ${volumesReaped} volume(s)`);

  return { containersReaped, volumesReaped, failures };
}

function short(id: string): string {
  return id.slice(0, 12);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
