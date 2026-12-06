/**
 * The `runs` queue: the seam between the API server and the worker pool.
 *
 * The API owns the Run row and the queue entry. The worker owns everything
 * that happens after a job is picked up. Nothing else crosses this boundary.
 */

import { Queue, type ConnectionOptions, type JobsOptions } from "bullmq";
import type { RunRequest } from "../types.js";

export const RUNS_QUEUE_NAME = "runs";

/** The one job name on this queue. Keeps room for others later. */
export const RUN_JOB_NAME = "execute-run";

/** Redis pub/sub channel the API uses to tell a running worker to stop. */
export function cancelChannelFor(runId: string): string {
  return `runs:cancel:${runId}`;
}

export interface RunJobData {
  /** The Run row id. The job is worthless without it. */
  readonly runId: string;
  readonly request: RunRequest;
}

export interface RunJobResult {
  readonly pullRequestUrl: string | null;
  readonly changed: boolean;
}

/**
 * Retries are for infrastructure flakes (sandbox provider hiccup, GitHub 5xx),
 * not for agent failures - the worker marks those `failed` and does not throw,
 * so they never retry. Three attempts with exponential backoff from 10s covers
 * a provider blip without letting a poisoned job burn an hour of sandbox time.
 *
 * Completed jobs are kept briefly for debugging, then reaped: a run's durable
 * record is the Run row, not the job. Failures are kept longer because that is
 * when someone goes looking.
 */
export const runJobOptions: JobsOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 10_000 },
  removeOnComplete: { age: 3_600, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 3_600, count: 5_000 },
};

/**
 * The slice of bullmq's Queue the API calls. Tests inject a fake; a real
 * `Queue<RunJobData, RunJobResult>` satisfies it structurally.
 */
export interface RunQueue {
  add(
    name: string,
    data: RunJobData,
    opts?: JobsOptions,
  ): Promise<{ readonly id?: string | undefined | null }>;
  getJob(jobId: string): Promise<{ remove(): Promise<unknown> } | undefined | null>;
}

/** The slice of ioredis used to signal a worker mid-run. */
export interface CancelPublisher {
  publish(channel: string, message: string): Promise<number>;
}

export function createRunsQueue(connection: ConnectionOptions): Queue<RunJobData, RunJobResult> {
  return new Queue<RunJobData, RunJobResult>(RUNS_QUEUE_NAME, {
    connection,
    defaultJobOptions: runJobOptions,
  });
}

/**
 * Enqueue a run. The job id is the run id, which makes enqueueing idempotent:
 * a retried POST cannot produce two sandboxes for one Run row.
 */
export async function enqueueRun(
  queue: RunQueue,
  runId: string,
  request: RunRequest,
): Promise<string> {
  const job = await queue.add(RUN_JOB_NAME, { runId, request }, { ...runJobOptions, jobId: runId });
  return job.id ?? runId;
}

export interface RunCanceller {
  cancel(runId: string): Promise<void>;
}

/**
 * Cancellation is two signals because a run can be in two places:
 *  - still waiting in Redis -> remove the job so it never starts;
 *  - already executing      -> publish on the cancel channel so the worker
 *                              tears its sandbox down.
 * Both are best-effort. The authoritative record is the Run row, which the
 * route has already set to `cancelled`; a worker that misses the signal finds
 * the row cancelled at its next checkpoint.
 */
export function createRunCanceller(queue: RunQueue, publisher: CancelPublisher): RunCanceller {
  return {
    async cancel(runId: string): Promise<void> {
      const job = await queue.getJob(runId);
      if (job) {
        // Throws if the job is active; that is expected and handled below.
        await job.remove().catch(() => undefined);
      }
      await publisher.publish(cancelChannelFor(runId), JSON.stringify({ runId, at: Date.now() }));
    },
  };
}
