/**
 * Opening the pull request: the last step of a run, and the one the user
 * actually sees. Octokit's 422s are famously opaque, so every failure the
 * agent can realistically hit is translated into a sentence that says what
 * went wrong and what to do about it.
 */

import { GitHubError, redact } from "./app.js";
import type { PullRequestResult } from "../types.js";

export interface PullRequestInput {
  readonly owner: string;
  readonly repo: string;
  /** Branch the agent pushed. */
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
}

/** What `openPullRequest` needs from Octokit, and nothing more. */
export interface CreatedPullRequest {
  readonly html_url: string;
  readonly number: number;
}

export type CreatePullRequestFn = (input: PullRequestInput) => Promise<CreatedPullRequest>;

export async function openPullRequest(
  create: CreatePullRequestFn,
  input: PullRequestInput,
): Promise<PullRequestResult> {
  const title = input.title.trim() === "" ? `Changes on ${input.head}` : input.title.trim();

  // The body is user- and model-authored and ends up public on github.com.
  // Redact unconditionally: a token quoted in agent output must not ship.
  const safe: PullRequestInput = {
    ...input,
    title: redact(title),
    body: redact(input.body),
  };

  let created: CreatedPullRequest;
  try {
    created = await create(safe);
  } catch (error: unknown) {
    throw explainFailure(error, safe);
  }

  if (typeof created.html_url !== "string" || typeof created.number !== "number") {
    throw new GitHubError(
      `GitHub accepted the pull request for ${safe.owner}/${safe.repo} but returned no URL or number.`,
    );
  }
  return { url: created.html_url, number: created.number };
}

// ---------------------------------------------------------------------------
// Failure translation
// ---------------------------------------------------------------------------

interface OctokitFailure {
  readonly status: number | null;
  /** Every message GitHub returned, lowercased, joined. */
  readonly detail: string;
}

function readFailure(error: unknown): OctokitFailure {
  if (typeof error !== "object" || error === null) {
    return { status: null, detail: String(error).toLowerCase() };
  }
  const record = error as Record<string, unknown>;
  const status = typeof record.status === "number" ? record.status : null;

  const messages: string[] = [];
  if (typeof record.message === "string") messages.push(record.message);

  const response = record.response;
  const data =
    typeof response === "object" && response !== null
      ? (response as Record<string, unknown>).data
      : undefined;
  if (typeof data === "object" && data !== null) {
    const dataRecord = data as Record<string, unknown>;
    if (typeof dataRecord.message === "string") messages.push(dataRecord.message);
    const errors = dataRecord.errors;
    if (Array.isArray(errors)) {
      for (const entry of errors) {
        if (typeof entry === "object" && entry !== null) {
          const entryRecord = entry as Record<string, unknown>;
          for (const key of ["message", "code", "field"] as const) {
            const value = entryRecord[key];
            if (typeof value === "string") messages.push(value);
          }
        }
      }
    }
  }
  return { status, detail: messages.join(" | ").toLowerCase() };
}

function explainFailure(error: unknown, input: PullRequestInput): GitHubError {
  const { status, detail } = readFailure(error);
  const repo = `${input.owner}/${input.repo}`;

  if (detail.includes("no commits between")) {
    return new GitHubError(
      `No pull request to open: branch "${input.head}" has no commits that "${input.base}" does not already have. ` +
        "The agent finished without changing any tracked file, or its commit was never pushed.",
      { cause: error },
    );
  }

  if (detail.includes("pull request already exists") || detail.includes("a pull request already")) {
    return new GitHubError(
      `A pull request is already open for "${input.head}" in ${repo}. ` +
        "Reuse it, or close it and start a new run so a fresh branch is created.",
      { cause: error },
    );
  }

  const missingRef = detail.includes("invalid") || detail.includes("not exist");

  // Check base first: "base is invalid" also mentions neither head nor a branch.
  if (missingRef && detail.includes("base")) {
    return new GitHubError(
      `Base branch "${input.base}" does not exist in ${repo}. Pick an existing branch to merge into.`,
      { cause: error },
    );
  }

  if (missingRef) {
    return new GitHubError(
      `Branch "${input.head}" was not found in ${repo}. ` +
        "The push step did not complete, so there is nothing to open a pull request from.",
      { cause: error },
    );
  }

  if (status === 403 || detail.includes("resource not accessible by integration")) {
    return new GitHubError(
      `The GitHub App is not allowed to open pull requests on ${repo}. ` +
        'Grant the app "Pull requests: Read and write" and "Contents: Read and write", then re-approve the installation.',
      { cause: error },
    );
  }

  if (status === 404) {
    return new GitHubError(
      `${repo} is not visible to this installation. ` +
        "Add the repository to the GitHub App installation, or check the repository name.",
      { cause: error },
    );
  }

  if (status === 401) {
    return new GitHubError(
      `GitHub rejected the installation token while opening a pull request on ${repo}. ` +
        "The token expired or the installation was removed; reinstall the app and retry the run.",
      { cause: error },
    );
  }

  const statusText = status === null ? "" : ` (HTTP ${status})`;
  return new GitHubError(
    `Could not open a pull request on ${repo}${statusText}: ${detail === "" ? "unknown error" : detail}`,
    { cause: error },
  );
}
