/**
 * The agent loop.
 *
 * Logically this runs "inside" the sandbox: every tool call is executed by
 * the sandbox, and the loop has no host filesystem access of its own. The
 * model is reached over the network from whichever process drives this.
 *
 * Nothing here is constructed at module scope. The model, the clock and the
 * cancellation signal are all injected, which is what makes the loop
 * testable without an API key.
 */

import { generateText, stepCountIs, type LanguageModel } from "ai";

import type { AgentRunResult, LogLevel, Sandbox } from "../types.js";
import { buildSystemPrompt, buildTaskPrompt } from "./prompt.js";
import { createRepoTools, createToolContext, shellQuote } from "./tools.js";

/** The only model family this project targets. */
export const DEFAULT_MODEL_ID = "claude-sonnet-5-5";
export const DEFAULT_MAX_STEPS = 40;

export class CancelledError extends Error {
  constructor(message = "run cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

export class StepBudgetExceededError extends Error {
  readonly maxSteps: number;
  constructor(maxSteps: number) {
    super(
      `agent exhausted its budget of ${maxSteps} steps without finishing; ` +
        "no pull request was opened",
    );
    this.name = "StepBudgetExceededError";
    this.maxSteps = maxSteps;
  }
}

export interface AgentInput {
  readonly sandbox: Sandbox;
  /** Absolute checkout root inside the sandbox. */
  readonly workdir: string;
  readonly task: string;
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly maxSteps?: number;
  /** Injected model. Tests pass a stub; production leaves it unset. */
  readonly model?: LanguageModel;
  readonly modelId?: string;
  readonly apiKey?: string;
  readonly log?: (level: LogLevel, message: string) => void | Promise<void>;
  /** Checked after every step. Returning true aborts with CancelledError. */
  readonly isCancelled?: () => boolean | Promise<boolean>;
  /** Fires on the overall run deadline. */
  readonly abortSignal?: AbortSignal;
  readonly commandTimeoutSec?: number;
}

export type AgentRunner = (input: AgentInput) => Promise<AgentRunResult>;

/**
 * Resolve the model. Deliberately lazy: `createAnthropic` reads the API key
 * at call time, so importing this module never requires credentials.
 */
async function resolveModel(input: AgentInput): Promise<LanguageModel> {
  if (input.model !== undefined) return input.model;
  const { createAnthropic } = await import("@ai-sdk/anthropic");
  const anthropic = createAnthropic(
    input.apiKey === undefined ? {} : { apiKey: input.apiKey },
  );
  return anthropic(input.modelId ?? DEFAULT_MODEL_ID);
}

export async function runAgent(input: AgentInput): Promise<AgentRunResult> {
  const log = input.log ?? (() => {});
  const maxSteps = input.maxSteps ?? DEFAULT_MAX_STEPS;
  const filesTouched = new Set<string>();

  const ctx = createToolContext({
    sandbox: input.sandbox,
    workdir: input.workdir,
    filesTouched,
    log,
    ...(input.commandTimeoutSec === undefined
      ? {}
      : { commandTimeoutSec: input.commandTimeoutSec }),
  });

  const throwIfCancelled = async (): Promise<void> => {
    if (input.isCancelled === undefined) return;
    if (await input.isCancelled()) throw new CancelledError();
  };

  // Once before the first model call, so a run cancelled while queueing
  // never burns a token.
  await throwIfCancelled();

  const model = await resolveModel(input);
  const tools = createRepoTools(ctx);

  await log("info", `agent starting (model ${input.modelId ?? DEFAULT_MODEL_ID}, max ${maxSteps} steps)`);

  let stepsSeen = 0;
  const result = await generateText({
    model,
    tools,
    system: buildSystemPrompt({
      repoFullName: input.repoFullName,
      baseBranch: input.baseBranch,
      headBranch: input.headBranch,
      workdir: input.workdir,
      maxSteps,
    }),
    prompt: buildTaskPrompt(input.task),
    stopWhen: stepCountIs(maxSteps),
    ...(input.abortSignal === undefined ? {} : { abortSignal: input.abortSignal }),
    onStepFinish: async (step) => {
      stepsSeen += 1;
      const calls = step.toolCalls.map((call) => call.toolName).join(", ");
      await log(
        "info",
        `step ${stepsSeen}/${maxSteps}${calls.length > 0 ? ` → ${calls}` : ""}`,
      );
      const text = step.text.trim();
      if (text.length > 0) await log("debug", text);
      // Cancellation checked between steps, mid-loop.
      await throwIfCancelled();
    },
  });

  // A loop that stopped only because it ran out of steps has not finished
  // its task. Failing here is better than shipping a half-done diff.
  if (result.finishReason === "tool-calls" && stepsSeen >= maxSteps) {
    throw new StepBudgetExceededError(maxSteps);
  }

  await throwIfCancelled();

  const changedFiles = await gitChangedFiles(input.sandbox, input.workdir);
  const touched =
    changedFiles.length > 0 ? changedFiles : [...filesTouched].sort();

  const summary = result.text.trim();
  const usage = result.totalUsage;

  await log(
    "info",
    changedFiles.length > 0
      ? `agent finished, ${changedFiles.length} file(s) changed`
      : "agent finished with no changes to the working tree",
  );

  return {
    changed: changedFiles.length > 0,
    summary:
      summary.length > 0
        ? summary
        : "The agent produced no summary for this run.",
    filesTouched: touched,
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Change detection
// ---------------------------------------------------------------------------

/**
 * Parse `git status --porcelain` output into repo-relative paths.
 * Exported because "did anything actually change?" decides whether a pull
 * request is opened at all, and that deserves its own test.
 */
export function parsePorcelain(stdout: string): string[] {
  const files = new Set<string>();
  for (const raw of stdout.split("\n")) {
    if (raw.length < 4) continue;
    const entry = raw.slice(3).trim();
    if (entry.length === 0) continue;
    // Renames and copies are reported as "old -> new".
    const arrow = entry.indexOf(" -> ");
    const path = arrow === -1 ? entry : entry.slice(arrow + 4);
    files.add(unquote(path));
  }
  return [...files].sort();
}

function unquote(path: string): string {
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    return path.slice(1, -1);
  }
  return path;
}

export async function gitChangedFiles(
  sandbox: Sandbox,
  workdir: string,
): Promise<string[]> {
  const result = await sandbox.exec(
    `git -C ${shellQuote(workdir)} status --porcelain`,
    { cwd: workdir, timeoutSec: 60 },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `git status failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
  return parsePorcelain(result.stdout);
}
