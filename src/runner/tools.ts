/**
 * The agent's tools.
 *
 * Every one of these acts on the repository through `Sandbox.exec`,
 * `Sandbox.readFile` and `Sandbox.writeFile`. None of them touches the host
 * filesystem: the agent runs against a checkout it cannot reach from here,
 * and that is the security boundary of the whole product.
 *
 * Tools never throw. A thrown error aborts the loop; a returned error string
 * lets the model read what went wrong and try something else.
 */

import { tool } from "ai";
import * as posix from "node:path/posix";
import { z } from "zod";

import type { ExecResult, LogLevel, Sandbox } from "../types.js";

export interface ToolContext {
  readonly sandbox: Sandbox;
  /** Absolute checkout root inside the sandbox. Tools refuse to escape it. */
  readonly workdir: string;
  /** Files the agent wrote through write_file / edit_file, repo-relative. */
  readonly filesTouched: Set<string>;
  readonly log: (level: LogLevel, message: string) => void | Promise<void>;
  /** Per-command wall clock cap for run_command and the shell-backed tools. */
  readonly commandTimeoutSec: number;
  /** Tool output longer than this is clipped before it reaches the model. */
  readonly maxOutputChars: number;
}

export interface ToolContextOptions {
  readonly sandbox: Sandbox;
  readonly workdir: string;
  readonly filesTouched?: Set<string>;
  readonly log?: (level: LogLevel, message: string) => void | Promise<void>;
  readonly commandTimeoutSec?: number;
  readonly maxOutputChars?: number;
}

export const DEFAULT_COMMAND_TIMEOUT_SEC = 120;
export const DEFAULT_MAX_OUTPUT_CHARS = 30_000;

export function createToolContext(options: ToolContextOptions): ToolContext {
  return {
    sandbox: options.sandbox,
    workdir: normalizeDir(options.workdir),
    filesTouched: options.filesTouched ?? new Set<string>(),
    log: options.log ?? (() => {}),
    commandTimeoutSec: options.commandTimeoutSec ?? DEFAULT_COMMAND_TIMEOUT_SEC,
    maxOutputChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
  };
}

// ---------------------------------------------------------------------------
// Path and shell safety
// ---------------------------------------------------------------------------

function normalizeDir(dir: string): string {
  const normalized = posix.normalize(dir);
  return normalized.endsWith("/") && normalized !== "/"
    ? normalized.slice(0, -1)
    : normalized;
}

export class PathEscapeError extends Error {
  constructor(requested: string, workdir: string) {
    super(`path ${requested} is outside the checkout root ${workdir}`);
    this.name = "PathEscapeError";
  }
}

/** Resolve a model-supplied path to an absolute path inside the checkout. */
export function resolveInside(workdir: string, requested: string): string {
  const root = normalizeDir(workdir);
  const joined = requested.startsWith("/")
    ? posix.normalize(requested)
    : posix.normalize(posix.join(root, requested));
  const abs = normalizeDir(joined);
  if (abs !== root && !abs.startsWith(`${root}/`)) {
    throw new PathEscapeError(requested, root);
  }
  return abs;
}

/** Single-quote a value for `sh -c`. The only safe way to interpolate. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function relativize(workdir: string, abs: string): string {
  const root = normalizeDir(workdir);
  return abs === root ? "." : abs.slice(root.length + 1);
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [clipped, ${text.length - max} more characters]`;
}

function describe(result: ExecResult, max: number): string {
  const parts: string[] = [];
  if (result.stdout.trim().length > 0) parts.push(result.stdout.trimEnd());
  if (result.stderr.trim().length > 0) {
    parts.push(`[stderr]\n${result.stderr.trimEnd()}`);
  }
  if (result.timedOut) parts.push("[command timed out]");
  parts.push(`[exit ${result.exitCode}]`);
  return clip(parts.join("\n"), max);
}

function failure(error: unknown): string {
  return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
}

// ---------------------------------------------------------------------------
// Tool set
// ---------------------------------------------------------------------------

export function createRepoTools(ctx: ToolContext) {
  const { sandbox, workdir } = ctx;

  const exec = (command: string, timeoutSec?: number): Promise<ExecResult> =>
    sandbox.exec(command, {
      cwd: workdir,
      timeoutSec: timeoutSec ?? ctx.commandTimeoutSec,
    });

  return {
    read_file: tool({
      description:
        "Read a file from the repository checkout. Returns the file with " +
        "1-based line numbers so you can refer to lines precisely.",
      inputSchema: z.object({
        path: z.string().describe("Path relative to the checkout root."),
        offset: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("First line to return, 1-based."),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("How many lines to return from offset."),
      }),
      execute: async ({ path, offset, limit }) => {
        try {
          const abs = resolveInside(workdir, path);
          const contents = await sandbox.readFile(abs);
          const lines = contents.split("\n");
          const start = (offset ?? 1) - 1;
          const end = limit === undefined ? lines.length : start + limit;
          const slice = lines.slice(start, end);
          if (slice.length === 0) {
            return `(${path} has ${lines.length} lines; nothing at that range)`;
          }
          const numbered = slice
            .map((line, i) => `${start + i + 1}\t${line}`)
            .join("\n");
          await ctx.log("debug", `read ${relativize(workdir, abs)}`);
          return clip(numbered, ctx.maxOutputChars);
        } catch (error) {
          return failure(error);
        }
      },
    }),

    write_file: tool({
      description:
        "Create a file, or replace one completely. Parent directories are " +
        "created for you. Prefer edit_file when the file already exists.",
      inputSchema: z.object({
        path: z.string().describe("Path relative to the checkout root."),
        content: z.string().describe("The full new contents of the file."),
      }),
      execute: async ({ path, content }) => {
        try {
          const abs = resolveInside(workdir, path);
          const dir = posix.dirname(abs);
          await exec(`mkdir -p ${shellQuote(dir)}`, 30);
          await sandbox.writeFile(abs, content);
          const rel = relativize(workdir, abs);
          ctx.filesTouched.add(rel);
          await ctx.log("info", `wrote ${rel} (${content.length} bytes)`);
          return `Wrote ${rel} (${content.split("\n").length} lines).`;
        } catch (error) {
          return failure(error);
        }
      },
    }),

    edit_file: tool({
      description:
        "Replace an exact string in a file. old_string must appear exactly " +
        "once unless replace_all is set, so include enough surrounding " +
        "context to make it unique.",
      inputSchema: z.object({
        path: z.string().describe("Path relative to the checkout root."),
        old_string: z.string().describe("Exact text to replace."),
        new_string: z.string().describe("Replacement text."),
        replace_all: z
          .boolean()
          .optional()
          .describe("Replace every occurrence instead of requiring one."),
      }),
      execute: async ({ path, old_string, new_string, replace_all }) => {
        try {
          if (old_string === new_string) {
            return "ERROR: old_string and new_string are identical.";
          }
          const abs = resolveInside(workdir, path);
          const before = await sandbox.readFile(abs);
          const occurrences = before.split(old_string).length - 1;
          if (occurrences === 0) {
            return `ERROR: old_string not found in ${path}.`;
          }
          if (occurrences > 1 && replace_all !== true) {
            return (
              `ERROR: old_string appears ${occurrences} times in ${path}. ` +
              "Add surrounding context to make it unique, or set replace_all."
            );
          }
          const after =
            replace_all === true
              ? before.replaceAll(old_string, new_string)
              : before.replace(old_string, new_string);
          await sandbox.writeFile(abs, after);
          const rel = relativize(workdir, abs);
          ctx.filesTouched.add(rel);
          await ctx.log(
            "info",
            `edited ${rel} (${occurrences > 1 ? `${occurrences} sites` : "1 site"})`,
          );
          return `Edited ${rel}.`;
        } catch (error) {
          return failure(error);
        }
      },
    }),

    list_dir: tool({
      description:
        "List a directory in the checkout. Directories are shown with a " +
        "trailing slash.",
      inputSchema: z.object({
        path: z
          .string()
          .optional()
          .describe("Directory relative to the checkout root. Defaults to '.'."),
      }),
      execute: async ({ path }) => {
        try {
          const abs = resolveInside(workdir, path ?? ".");
          const result = await exec(`ls -1Ap -- ${shellQuote(abs)}`, 30);
          if (result.exitCode !== 0) {
            return `ERROR: cannot list ${path ?? "."}: ${result.stderr.trim()}`;
          }
          const entries = result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          if (entries.length === 0) return `(${path ?? "."} is empty)`;
          return clip(entries.join("\n"), ctx.maxOutputChars);
        } catch (error) {
          return failure(error);
        }
      },
    }),

    grep: tool({
      description:
        "Search the checkout for a regular expression. Returns matching " +
        "lines prefixed with file and line number.",
      inputSchema: z.object({
        pattern: z.string().describe("POSIX extended regular expression."),
        path: z
          .string()
          .optional()
          .describe("File or directory to search. Defaults to the checkout."),
        include: z
          .string()
          .optional()
          .describe("Filename glob to restrict the search, e.g. '*.ts'."),
        max_results: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Cap on matching lines. Defaults to 200."),
      }),
      execute: async ({ pattern, path, include, max_results }) => {
        try {
          const abs = resolveInside(workdir, path ?? ".");
          const limit = max_results ?? 200;
          const flags = [
            "-rnE",
            "--binary-files=without-match",
            "--exclude-dir=.git",
            "--exclude-dir=node_modules",
          ];
          if (include !== undefined) flags.push(`--include=${shellQuote(include)}`);
          const command =
            `grep ${flags.join(" ")} -e ${shellQuote(pattern)} -- ${shellQuote(abs)}` +
            ` | head -n ${limit}`;
          const result = await exec(command, 60);
          const out = result.stdout.trimEnd();
          if (out.length === 0) {
            return `No matches for ${pattern}.`;
          }
          const relative = out
            .split("\n")
            .map((line) =>
              line.startsWith(`${workdir}/`)
                ? line.slice(workdir.length + 1)
                : line,
            )
            .join("\n");
          return clip(relative, ctx.maxOutputChars);
        } catch (error) {
          return failure(error);
        }
      },
    }),

    run_command: tool({
      description:
        "Run a shell command in the checkout root. Use it for the project's " +
        "own test, build or lint scripts. The sandbox may have no network, " +
        "so commands that fetch dependencies will fail.",
      inputSchema: z.object({
        command: z.string().describe("Shell command, run with sh -c."),
        timeout_sec: z
          .number()
          .int()
          .min(1)
          .max(900)
          .optional()
          .describe("Wall clock cap for this command."),
      }),
      execute: async ({ command, timeout_sec }) => {
        try {
          await ctx.log("info", `$ ${command}`);
          const result = await exec(command, timeout_sec);
          return describe(result, ctx.maxOutputChars);
        } catch (error) {
          return failure(error);
        }
      },
    }),
  };
}

export type RepoTools = ReturnType<typeof createRepoTools>;
