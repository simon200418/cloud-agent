/**
 * No network. Every test stubs the two seams that would touch GitHub:
 * the token minter and the pull-request creator.
 */

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";

import {
  GitHubError,
  InstallationTokenCache,
  loadGitHubConfig,
  redact,
  secrets,
  type GitHubConfig,
  type MintedToken,
} from "../src/github/app.js";
import {
  assertValidBaseBranch,
  authenticatedCloneUrl,
  branchNameForRun,
  parseRepoFullName,
  publicCloneUrl,
  shortRunId,
} from "../src/github/checkout.js";
import { openPullRequest, type PullRequestInput } from "../src/github/pr.js";
import {
  parseInstallationWebhook,
  signPayload,
  verifySignature,
  WebhookVerificationError,
} from "../src/github/webhooks.js";
import { createGitHubService } from "../src/github/index.js";

const TOKEN = "ghs_FAKEtokenFAKEtokenFAKEtoken0123456789";
const SECRET = "shhh-webhook-secret";

const CONFIG: GitHubConfig = {
  appId: "123456",
  privateKey: "-----BEGIN RSA PRIVATE KEY-----\nnot-a-real-key\n-----END RSA PRIVATE KEY-----",
  webhookSecret: SECRET,
};

function mintedIn(minutes: number, token = TOKEN): MintedToken {
  return { token, expiresAt: new Date(Date.now() + minutes * 60_000).toISOString() };
}

beforeEach(() => {
  secrets.clear();
});

// ---------------------------------------------------------------------------

describe("config", () => {
  it("names the missing variable", () => {
    for (const missing of ["GITHUB_APP_ID", "GITHUB_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET"]) {
      const env: Record<string, string | undefined> = {
        GITHUB_APP_ID: "123456",
        GITHUB_PRIVATE_KEY: CONFIG.privateKey,
        GITHUB_WEBHOOK_SECRET: SECRET,
      };
      delete env[missing];
      assert.throws(
        () => loadGitHubConfig(env),
        (error: unknown) =>
          error instanceof GitHubError && error.message.includes(missing),
        `expected a GitHubError naming ${missing}`,
      );
    }
  });

  it("accepts escaped newlines in the private key and rejects a non-numeric app id", () => {
    const config = loadGitHubConfig({
      GITHUB_APP_ID: "42",
      GITHUB_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\\nabc\\n-----END RSA PRIVATE KEY-----",
      GITHUB_WEBHOOK_SECRET: SECRET,
    });
    assert.ok(config.privateKey.includes("\n"));
    assert.ok(!config.privateKey.includes("\\n"));

    assert.throws(
      () =>
        loadGitHubConfig({
          GITHUB_APP_ID: "my-app",
          GITHUB_PRIVATE_KEY: CONFIG.privateKey,
          GITHUB_WEBHOOK_SECRET: SECRET,
        }),
      /GITHUB_APP_ID/,
    );
  });

  it("never echoes the private key back in an error", () => {
    const key = "-----BEGIN RSA PRIVATE KEY-----\nSUPERSECRETKEYMATERIAL\n-----END RSA PRIVATE KEY-----";
    secrets.remember(key);
    assert.ok(!redact(new Error(`boom ${key}`)).includes("SUPERSECRETKEYMATERIAL"));
  });
});

// ---------------------------------------------------------------------------

describe("redaction", () => {
  it("strips a registered token from strings, errors and objects", () => {
    secrets.remember(TOKEN);
    assert.ok(!redact(`using ${TOKEN} now`).includes(TOKEN));
    assert.ok(!redact(new Error(`failed with ${TOKEN}`)).includes(TOKEN));
    assert.ok(!redact({ authorization: `Bearer ${TOKEN}` }).includes(TOKEN));
    assert.match(redact(`using ${TOKEN}`), /\[REDACTED\]/);
  });

  it("strips token-shaped strings that were never registered", () => {
    const unknownToken = "ghs_neverRegisteredButStillSecret123456";
    assert.ok(!redact(`oops ${unknownToken}`).includes(unknownToken));
  });

  it("strips credentials out of a clone URL", () => {
    secrets.remember(TOKEN);
    const url = authenticatedCloneUrl("acme/widgets", TOKEN);
    assert.ok(url.includes(TOKEN));
    assert.ok(!redact(`git clone ${url}`).includes(TOKEN));
  });

  it("SECURITY: the token does not leak into a thrown pull request error", async () => {
    secrets.remember(TOKEN);
    const service = createGitHubService({
      config: CONFIG,
      mintToken: async () => mintedIn(60),
      // The failure path quotes the raw request, token and all.
      createPullRequest: async (token) => {
        throw Object.assign(new Error(`Request failed: Authorization: token ${token}`), {
          status: 500,
          response: { data: { message: `token ${token} rejected`, errors: [{ message: token }] } },
        });
      },
    });

    const checkout = await service.prepareCheckout(99, "acme/widgets", "main", "run-1");
    await assert.rejects(
      () => service.openPullRequest(99, "acme/widgets", checkout, "Title", "Body"),
      (error: unknown) => {
        assert.ok(error instanceof GitHubError);
        const dump = [
          error.message,
          String(error),
          error.stack ?? "",
          redact(error),
          String((error as { cause?: unknown }).cause ?? ""),
        ].join("\n");
        assert.ok(!dump.includes(TOKEN), "installation token leaked into the error");
        return true;
      },
    );
  });

  it("SECURITY: a token quoted in the PR body never reaches GitHub", async () => {
    let sent: PullRequestInput | null = null;
    const service = createGitHubService({
      config: CONFIG,
      mintToken: async () => mintedIn(60),
      createPullRequest: async (_token, input) => {
        sent = input;
        return { html_url: "https://github.com/acme/widgets/pull/7", number: 7 };
      },
    });

    const checkout = await service.prepareCheckout(99, "acme/widgets", "main", "run-1");
    await service.openPullRequest(
      99,
      "acme/widgets",
      checkout,
      "Fix the thing",
      `The agent ran: git push ${checkout.token}`,
    );

    assert.ok(sent !== null);
    const body = (sent as PullRequestInput).body;
    assert.ok(!body.includes(checkout.token), "token leaked into the PR body");
    assert.match(body, /\[REDACTED\]/);
  });
});

// ---------------------------------------------------------------------------

describe("installation tokens", () => {
  it("caches until shortly before expiry, then mints again", async () => {
    let calls = 0;
    let clock = Date.parse("2026-01-01T00:00:00Z");
    const cache = new InstallationTokenCache(
      async () => {
        calls += 1;
        return { token: `${TOKEN}-${calls}`, expiresAt: new Date(clock + 60 * 60_000).toISOString() };
      },
      { safetyMarginMs: 5 * 60_000, now: () => clock },
    );

    assert.equal(await cache.get(7), `${TOKEN}-1`);
    clock += 50 * 60_000; // still inside the safety margin
    assert.equal(await cache.get(7), `${TOKEN}-1`);
    assert.equal(calls, 1);

    clock += 6 * 60_000; // now within 5 minutes of expiry
    assert.equal(await cache.get(7), `${TOKEN}-2`);
    assert.equal(calls, 2);
  });

  it("keys the cache per installation and collapses concurrent requests", async () => {
    let calls = 0;
    const cache = new InstallationTokenCache(async (id) => {
      calls += 1;
      await Promise.resolve();
      return { token: `token-for-${id}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    });

    const [a, b, c] = await Promise.all([cache.get(1), cache.get(1), cache.get(2)]);
    assert.equal(a, "token-for-1");
    assert.equal(b, "token-for-1");
    assert.equal(c, "token-for-2");
    assert.equal(calls, 2);
  });

  it("registers minted tokens for redaction", async () => {
    const cache = new InstallationTokenCache(async () => mintedIn(60, "sekrit-value-aaaa"));
    const token = await cache.get(1);
    assert.ok(!redact(`log line: ${token}`).includes(token));
  });

  it("rejects a non-positive installation id", async () => {
    const service = createGitHubService({ config: CONFIG, mintToken: async () => mintedIn(60) });
    await assert.rejects(() => service.installationToken(0), /installation id/i);
  });
});

// ---------------------------------------------------------------------------

describe("checkout", () => {
  it("names branches deterministically from the run id", () => {
    assert.equal(branchNameForRun("Run-42"), "cloud-agent/run-42");
    assert.equal(branchNameForRun("Run-42"), branchNameForRun("Run-42"));
    assert.notEqual(branchNameForRun("run-a"), branchNameForRun("run-b"));
  });

  it("produces a valid git ref from hostile run ids", () => {
    const hostile = [
      "run 42 with spaces",
      "../../etc/passwd",
      "feature//double",
      "ref.lock",
      "~^:?*[\\]",
      "a".repeat(200),
      "--leading-dashes--",
      "émojis-🚀-here",
      "9f8e7d6c-5b4a-3210-9876-543210fedcba",
    ];
    for (const runId of hostile) {
      const branch = branchNameForRun(runId);
      assert.ok(branch.startsWith("cloud-agent/"), branch);
      assert.ok(!/\s/.test(branch), `whitespace in ${branch}`);
      assert.ok(!branch.includes("//"), `double slash in ${branch}`);
      assert.ok(!branch.includes(".."), `".." in ${branch}`);
      assert.ok(!branch.endsWith(".lock") && !branch.endsWith("/"), branch);
      assert.ok(!/[~^:?*[\\]/.test(branch), `invalid ref char in ${branch}`);
      assert.ok(branch.length <= "cloud-agent/".length + 24, `too long: ${branch}`);
      assert.equal(branch, branchNameForRun(runId));
    }
    assert.notEqual(shortRunId("a".repeat(200)), shortRunId("b".repeat(200)));
  });

  it("builds clone URLs and parses repo names", () => {
    assert.deepEqual(parseRepoFullName("acme/widgets.git"), { owner: "acme", repo: "widgets" });
    assert.throws(() => parseRepoFullName("widgets"), /owner\/repo/);
    assert.equal(publicCloneUrl("acme/widgets"), "https://github.com/acme/widgets.git");
    assert.equal(
      authenticatedCloneUrl("acme/widgets", "abc123"),
      "https://x-access-token:abc123@github.com/acme/widgets.git",
    );
  });

  it("rejects an unusable base branch", () => {
    assert.equal(assertValidBaseBranch("  main  "), "main");
    for (const bad of ["", "has space", "a..b", "a//b", "trailing/", "x.lock"]) {
      assert.throws(() => assertValidBaseBranch(bad), /base branch/i, bad);
    }
  });

  it("returns an authenticated checkout from the service", async () => {
    const service = createGitHubService({ config: CONFIG, mintToken: async () => mintedIn(60) });
    const checkout = await service.prepareCheckout(5, "acme/widgets", "main", "run-abc");
    assert.equal(checkout.baseBranch, "main");
    assert.equal(checkout.headBranch, "cloud-agent/run-abc");
    assert.equal(checkout.token, TOKEN);
    assert.ok(checkout.cloneUrl.startsWith("https://x-access-token:"));
    assert.ok(checkout.cloneUrl.endsWith("@github.com/acme/widgets.git"));
  });
});

// ---------------------------------------------------------------------------

describe("pull requests", () => {
  const input: PullRequestInput = {
    owner: "acme",
    repo: "widgets",
    head: "cloud-agent/run-1",
    base: "main",
    title: "Fix the thing",
    body: "Did the thing.",
  };

  function failWith(status: number, ...messages: string[]): unknown {
    return Object.assign(new Error(messages[0] ?? "error"), {
      status,
      response: { data: { message: messages[0], errors: messages.map((m) => ({ message: m })) } },
    });
  }

  it("returns the url and number", async () => {
    const result = await openPullRequest(
      async () => ({ html_url: "https://github.com/acme/widgets/pull/12", number: 12 }),
      input,
    );
    assert.deepEqual(result, { url: "https://github.com/acme/widgets/pull/12", number: 12 });
  });

  it("explains: no commits between branches", async () => {
    await assert.rejects(
      () =>
        openPullRequest(() => {
          throw failWith(422, "No commits between main and cloud-agent/run-1");
        }, input),
      (error: unknown) => {
        assert.ok(error instanceof GitHubError);
        assert.match(error.message, /no commits/i);
        assert.match(error.message, /did not change|without changing|no commits that/i);
        return true;
      },
    );
  });

  it("explains: a pull request is already open", async () => {
    await assert.rejects(
      () =>
        openPullRequest(() => {
          throw failWith(422, "A pull request already exists for acme:cloud-agent/run-1.");
        }, input),
      (error: unknown) =>
        error instanceof GitHubError && /already open for "cloud-agent\/run-1"/.test(error.message),
    );
  });

  it("explains: head branch not found", async () => {
    await assert.rejects(
      () =>
        openPullRequest(() => {
          throw failWith(422, "Invalid value for head");
        }, input),
      (error: unknown) =>
        error instanceof GitHubError && /was not found|push step/.test(error.message),
    );
  });

  it("explains: base branch not found", async () => {
    await assert.rejects(
      () =>
        openPullRequest(() => {
          throw failWith(422, "Field base is invalid");
        }, input),
      (error: unknown) => error instanceof GitHubError && /Base branch "main"/.test(error.message),
    );
  });

  it("explains: insufficient permissions", async () => {
    await assert.rejects(
      () =>
        openPullRequest(() => {
          throw failWith(403, "Resource not accessible by integration");
        }, input),
      (error: unknown) =>
        error instanceof GitHubError && /Pull requests: Read and write/.test(error.message),
    );
  });

  it("explains: repository not visible to the installation", async () => {
    await assert.rejects(
      () =>
        openPullRequest(() => {
          throw failWith(404, "Not Found");
        }, input),
      (error: unknown) => error instanceof GitHubError && /not visible/.test(error.message),
    );
  });

  it("falls back to a readable message for anything else", async () => {
    await assert.rejects(
      () =>
        openPullRequest(() => {
          throw failWith(500, "Server Error");
        }, input),
      (error: unknown) =>
        error instanceof GitHubError && /HTTP 500/.test(error.message),
    );
  });
});

// ---------------------------------------------------------------------------

describe("webhooks", () => {
  const createdBody = JSON.stringify({
    action: "created",
    installation: {
      id: 4242,
      account: { login: "acme" },
      repository_selection: "selected",
    },
    repositories: [{ full_name: "acme/widgets" }, { full_name: "acme/gadgets" }],
    sender: { login: "octocat" },
  });

  const deletedBody = JSON.stringify({
    action: "deleted",
    installation: { id: 4242, account: { login: "acme" } },
    sender: { login: "octocat" },
  });

  it("verifies a correct signature and rejects everything else", () => {
    const signature = signPayload(SECRET, createdBody);
    assert.ok(verifySignature(SECRET, createdBody, signature));
    assert.ok(verifySignature(SECRET, Buffer.from(createdBody), signature));

    assert.ok(!verifySignature(SECRET, createdBody, undefined));
    assert.ok(!verifySignature(SECRET, createdBody, ""));
    assert.ok(!verifySignature(SECRET, createdBody, signature.slice(0, -1) + "0"));
    assert.ok(!verifySignature(SECRET, createdBody, "sha256=short"));
    assert.ok(!verifySignature(SECRET, createdBody, signature.replace("sha256=", "sha1=")));
    assert.ok(!verifySignature("other-secret", createdBody, signature));
    assert.ok(!verifySignature(SECRET, createdBody + " ", signature));
  });

  it("parses installation.created", () => {
    const result = parseInstallationWebhook({
      secret: SECRET,
      body: createdBody,
      signature: signPayload(SECRET, createdBody),
      event: "installation",
    });
    assert.deepEqual(result, {
      kind: "installation.created",
      installationId: 4242,
      accountLogin: "acme",
      repositorySelection: "selected",
      repositories: ["acme/widgets", "acme/gadgets"],
      senderLogin: "octocat",
    });
  });

  it("parses installation.deleted", () => {
    const result = parseInstallationWebhook({
      secret: SECRET,
      body: deletedBody,
      signature: signPayload(SECRET, deletedBody),
      event: "installation",
    });
    assert.deepEqual(result, {
      kind: "installation.deleted",
      installationId: 4242,
      accountLogin: "acme",
      senderLogin: "octocat",
    });
  });

  it("ignores other events and other installation actions", () => {
    const body = JSON.stringify({ action: "opened", issue: { number: 1 } });
    assert.deepEqual(
      parseInstallationWebhook({
        secret: SECRET,
        body,
        signature: signPayload(SECRET, body),
        event: "issues",
      }),
      { kind: "ignored", event: "issues", action: "opened" },
    );

    const suspended = JSON.stringify({ action: "suspend", installation: { id: 1 } });
    assert.deepEqual(
      parseInstallationWebhook({
        secret: SECRET,
        body: suspended,
        signature: signPayload(SECRET, suspended),
        event: "installation",
      }),
      { kind: "ignored", event: "installation", action: "suspend" },
    );
  });

  it("rejects an unverified payload before parsing it", () => {
    assert.throws(
      () =>
        parseInstallationWebhook({
          secret: SECRET,
          body: createdBody,
          signature: signPayload("wrong-secret", createdBody),
          event: "installation",
        }),
      WebhookVerificationError,
    );

    assert.throws(
      () =>
        parseInstallationWebhook({
          secret: SECRET,
          body: createdBody,
          signature: undefined,
          event: "installation",
        }),
      /missing or does not match/,
    );
  });

  it("rejects verified-but-malformed payloads", () => {
    const notJson = "{nope";
    assert.throws(
      () =>
        parseInstallationWebhook({
          secret: SECRET,
          body: notJson,
          signature: signPayload(SECRET, notJson),
          event: "installation",
        }),
      /valid JSON/,
    );

    const noId = JSON.stringify({ action: "created", installation: {} });
    assert.throws(
      () =>
        parseInstallationWebhook({
          secret: SECRET,
          body: noId,
          signature: signPayload(SECRET, noId),
          event: "installation",
        }),
      /installation\.id/,
    );
  });
});
