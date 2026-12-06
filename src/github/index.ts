/**
 * The GitHub integration, assembled.
 *
 * `createGitHubService` is the only thing the rest of the app imports: the
 * worker asks for a checkout and a pull request and never sees a token except
 * inside the `RepoCheckout` it hands straight to the sandbox.
 */

import { Octokit } from "@octokit/rest";

import {
  GitHubError,
  InstallationTokenCache,
  createAppTokenMinter,
  loadGitHubConfig,
  redact,
  secrets,
  type GitHubConfig,
  type TokenMinter,
} from "./app.js";
import {
  assertValidBaseBranch,
  authenticatedCloneUrl,
  branchNameForRun,
  parseRepoFullName,
} from "./checkout.js";
import { openPullRequest, type CreatedPullRequest, type PullRequestInput } from "./pr.js";
import type { GitHubService, PullRequestResult, RepoCheckout } from "../types.js";

export interface GitHubServiceOptions {
  /** Defaults to `loadGitHubConfig()` — i.e. the process environment. */
  readonly config?: GitHubConfig;
  /** Override for tests: mint a token without touching the network. */
  readonly mintToken?: TokenMinter;
  /** Override for tests: create a PR without touching the network. */
  readonly createPullRequest?: (
    token: string,
    input: PullRequestInput,
  ) => Promise<CreatedPullRequest>;
  readonly safetyMarginMs?: number;
  readonly now?: () => number;
}

export function createGitHubService(options: GitHubServiceOptions = {}): GitHubService {
  const config = options.config ?? loadGitHubConfig();
  const mint = options.mintToken ?? createAppTokenMinter(config);
  const tokens = new InstallationTokenCache(mint, {
    ...(options.safetyMarginMs === undefined ? {} : { safetyMarginMs: options.safetyMarginMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const createPullRequest = options.createPullRequest ?? octokitCreatePullRequest;

  return {
    async installationToken(installationId: number): Promise<string> {
      assertInstallationId(installationId);
      return tokens.get(installationId);
    },

    async prepareCheckout(
      installationId: number,
      repoFullName: string,
      baseBranch: string,
      runId: string,
    ): Promise<RepoCheckout> {
      assertInstallationId(installationId);
      parseRepoFullName(repoFullName);
      const base = assertValidBaseBranch(baseBranch);
      const token = await tokens.get(installationId);

      return {
        cloneUrl: authenticatedCloneUrl(repoFullName, token),
        token,
        baseBranch: base,
        headBranch: branchNameForRun(runId),
      };
    },

    async openPullRequest(
      installationId: number,
      repoFullName: string,
      checkout: RepoCheckout,
      title: string,
      body: string,
    ): Promise<PullRequestResult> {
      assertInstallationId(installationId);
      const { owner, repo } = parseRepoFullName(repoFullName);
      const token = await tokens.get(installationId);

      return openPullRequest((input) => createPullRequest(token, input), {
        owner,
        repo,
        head: checkout.headBranch,
        base: checkout.baseBranch,
        title,
        body,
      });
    },
  };
}

async function octokitCreatePullRequest(
  token: string,
  input: PullRequestInput,
): Promise<CreatedPullRequest> {
  const octokit = new Octokit({ auth: token });
  const response = await octokit.pulls.create({
    owner: input.owner,
    repo: input.repo,
    head: input.head,
    base: input.base,
    title: input.title,
    body: input.body,
    maintainer_can_modify: true,
  });
  return { html_url: response.data.html_url, number: response.data.number };
}

function assertInstallationId(installationId: number): void {
  if (!Number.isInteger(installationId) || installationId <= 0) {
    throw new GitHubError(
      `Invalid installation id ${JSON.stringify(installationId)}. ` +
        "It comes from the GitHub App installation webhook and must be a positive integer.",
    );
  }
}

export {
  GitHubError,
  InstallationTokenCache,
  loadGitHubConfig,
  redact,
  secrets,
  type GitHubConfig,
} from "./app.js";
export {
  assertValidBaseBranch,
  authenticatedCloneUrl,
  branchNameForRun,
  parseRepoFullName,
  publicCloneUrl,
  shortRunId,
} from "./checkout.js";
export { openPullRequest, type PullRequestInput } from "./pr.js";
export {
  parseInstallationWebhook,
  signPayload,
  verifySignature,
  WebhookVerificationError,
  type WebhookResult,
} from "./webhooks.js";
