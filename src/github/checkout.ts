/**
 * Clone URL construction and branch naming.
 *
 * Nothing here talks to the network: it is pure string work, which is what
 * makes branch naming cheap to test and impossible to get subtly wrong once.
 */

import { createHash } from "node:crypto";

import { GitHubError } from "./app.js";

export const BRANCH_PREFIX = "cloud-agent";

/** Cap on the part after the prefix. Keeps full refs well under git/GitHub limits. */
export const MAX_SLUG_LENGTH = 24;

export interface RepoCoordinates {
  readonly owner: string;
  readonly repo: string;
}

/** Split "owner/repo" with a message the user can act on when it is malformed. */
export function parseRepoFullName(repoFullName: string): RepoCoordinates {
  const parts = repoFullName.trim().split("/");
  const owner = parts[0] ?? "";
  const repo = parts[1] ?? "";
  if (parts.length !== 2 || owner === "" || repo === "") {
    throw new GitHubError(
      `Invalid repository name ${JSON.stringify(repoFullName)}. Expected the form "owner/repo", for example "acme/widgets".`,
    );
  }
  return { owner, repo: repo.replace(/\.git$/, "") };
}

/**
 * Deterministic, git-safe branch name for a run: `cloud-agent/<short-run-id>`.
 *
 * The same runId always yields the same branch, so a retried push targets the
 * branch it already created instead of littering the repo.
 */
export function branchNameForRun(runId: string): string {
  return `${BRANCH_PREFIX}/${shortRunId(runId)}`;
}

/** Lowercase, git-ref-safe, length-capped, collision-resistant. */
export function shortRunId(runId: string): string {
  if (typeof runId !== "string" || runId.trim() === "") {
    throw new GitHubError("Cannot derive a branch name from an empty run id.");
  }

  const slug = trimRefEdges(
    runId
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/\.{2,}/g, "."),
  );

  // Long or unusable ids collapse to a hash so the ref stays short and unique.
  if (slug === "" || slug.length > MAX_SLUG_LENGTH || slug.endsWith(".lock")) {
    const digest = createHash("sha256").update(runId).digest("hex").slice(0, 12);
    const head = trimRefEdges(slug.slice(0, MAX_SLUG_LENGTH - digest.length - 1));
    return head === "" ? digest : `${head}-${digest}`;
  }
  return slug;
}

function trimRefEdges(value: string): string {
  return value.replace(/^[-._]+/, "").replace(/[-._]+$/, "");
}

/**
 * HTTPS clone URL carrying the installation token as basic auth.
 *
 * The token is deliberately embedded: git needs it, and the caller holds the
 * URL only inside the sandbox. It must never be logged, so anything that
 * prints a checkout goes through `redact()` first.
 */
export function authenticatedCloneUrl(repoFullName: string, token: string): string {
  const { owner, repo } = parseRepoFullName(repoFullName);
  if (token === "") {
    throw new GitHubError("Cannot build a clone URL without an installation token.");
  }
  return `https://x-access-token:${encodeURIComponent(token)}@github.com/${owner}/${repo}.git`;
}

/** Clone URL with no credentials, safe to show a user or write to a log. */
export function publicCloneUrl(repoFullName: string): string {
  const { owner, repo } = parseRepoFullName(repoFullName);
  return `https://github.com/${owner}/${repo}.git`;
}

/** Reject a base branch that git would not accept, before the sandbox tries. */
export function assertValidBaseBranch(baseBranch: string): string {
  const branch = baseBranch.trim();
  const invalid =
    branch === "" ||
    /[\s~^:?*[\\]/.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock");
  if (invalid) {
    throw new GitHubError(
      `Invalid base branch ${JSON.stringify(baseBranch)}. Use a plain branch name such as "main".`,
    );
  }
  return branch;
}
