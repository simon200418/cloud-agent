/**
 * `POST /api/github/webhook` — the only unauthenticated write route in the
 * service, and the one the GitHub App's setup instructions point at.
 *
 * Two properties this route lives or dies by:
 *
 *   1. THE RAW BODY IS THE MESSAGE. `X-Hub-Signature-256` is an HMAC over the
 *      exact bytes GitHub sent. `express.json()` parses and discards them, and
 *      a re-serialised payload will not verify (key order, whitespace, unicode
 *      escapes all differ). So this router mounts `express.raw()` itself and
 *      app.ts mounts it ahead of the global JSON parser, which then skips the
 *      request because body-parser marks an already-parsed body.
 *
 *   2. THE SIGNATURE IS THE AUTHENTICATION. There is no bearer token on a
 *      GitHub delivery, so `requireUser` must not sit in front of this route.
 *      Verification happens before the payload is parsed and before anything
 *      is written; a bad signature touches no store.
 *
 * The response is deliberately small and fast. GitHub retries any non-2xx, so
 * work that could be slow does not belong between the delivery and the 202.
 */

import express from "express";
import type { Request, Response, Router } from "express";

import {
  EVENT_HEADER,
  SIGNATURE_HEADER,
  WebhookVerificationError,
  parseInstallationWebhook,
  type WebhookResult,
} from "../../github/webhooks.js";
import { ApiError, asyncRoute } from "./runs.js";

/**
 * Narrow logger, restated rather than imported from app.ts so the module
 * graph stays a DAG (app.ts -> routes/*, never the other way). The `Logger`
 * app.ts exports satisfies it structurally.
 */
export interface WebhookLogger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/**
 * The slice of the Installation table the webhook writes.
 *
 * Both methods must be idempotent: GitHub redelivers on any non-2xx and will
 * happily send the same delivery id twice.
 */
export interface InstallationWebhookStore {
  /** Create the row, or refresh the one that already exists. */
  upsertInstallation(input: {
    readonly githubId: number;
    readonly accountLogin: string;
  }): Promise<void>;
  /** Remove the row if it exists. A missing row is success, not an error. */
  removeInstallation(githubId: number): Promise<void>;
}

export interface GitHubWebhookDeps {
  /** GITHUB_WEBHOOK_SECRET. The whole trust boundary. */
  readonly secret: string;
  readonly installations: InstallationWebhookStore;
  readonly logger: WebhookLogger;
  /** Max delivery size. GitHub caps payloads at 25MB; we care about far less. */
  readonly bodyLimit?: string;
}

/** What the route answers with. `handled` is the parse result's kind. */
export interface WebhookAck {
  readonly ok: boolean;
  readonly handled: string;
}

export function createGitHubWebhookRouter(deps: GitHubWebhookDeps): Router {
  const router = express.Router();

  // Raw, not JSON: see note 1 above. `type` matches GitHub's content type;
  // a form-encoded delivery (the App's other option) is not supported and
  // falls through to the signature check, which rejects it.
  router.post(
    "/",
    express.raw({ type: "application/json", limit: deps.bodyLimit ?? "1mb" }),
    asyncRoute(async (req: Request, res: Response) => {
      const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

      let result: WebhookResult;
      try {
        result = parseInstallationWebhook({
          secret: deps.secret,
          body,
          signature: req.get(SIGNATURE_HEADER),
          event: req.get(EVENT_HEADER),
        });
      } catch (error) {
        if (error instanceof WebhookVerificationError) {
          // 401, through the shared error handler, with no detail about why:
          // the only caller who should ever see this is an attacker. No store
          // write has happened and none will.
          deps.logger.warn(
            { event: req.get(EVENT_HEADER), err: error },
            "github webhook rejected",
          );
          throw ApiError.unauthorized("Invalid webhook signature.");
        }
        throw error;
      }

      switch (result.kind) {
        case "installation.created":
          await deps.installations.upsertInstallation({
            githubId: result.installationId,
            accountLogin: result.accountLogin,
          });
          deps.logger.info(
            { installationId: result.installationId, account: result.accountLogin },
            "github app installed",
          );
          break;
        case "installation.deleted":
          await deps.installations.removeInstallation(result.installationId);
          deps.logger.info(
            { installationId: result.installationId, account: result.accountLogin },
            "github app uninstalled",
          );
          break;
        default:
          deps.logger.debug(
            { event: result.event, action: result.action },
            "github webhook ignored",
          );
          break;
      }

      const ack: WebhookAck = { ok: true, handled: result.kind };
      res.status(202).json(ack);
    }),
  );

  return router;
}

// ---------------------------------------------------------------------------
// Prisma adapter
// ---------------------------------------------------------------------------

/** Loosely typed for the same reason as the stores in runs.ts. */
export interface PrismaInstallationWebhookClient {
  installation: {
    upsert(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<{ count: number }>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
}

export interface PrismaInstallationWebhookOptions {
  /**
   * The user a brand-new installation is attached to.
   *
   * TODO(auth): this exists because `Installation.userId` is a required FK and
   * nothing yet links a GitHub account to one of our users — the same gap
   * `createDevAuthenticator` papers over. Once GitHub OAuth lands, the sender
   * of the installation event resolves to a real user and this option goes
   * away. Until then: unset means an installation for an unknown account is
   * refreshed if the row already exists and otherwise skipped, rather than
   * silently attached to whoever happens to be first in the dev allowlist.
   */
  readonly ownerUserId?: string | undefined;
}

export function createPrismaInstallationWebhookStore(
  prisma: PrismaInstallationWebhookClient,
  options: PrismaInstallationWebhookOptions = {},
): InstallationWebhookStore {
  const ownerUserId = options.ownerUserId;
  return {
    async upsertInstallation(input): Promise<void> {
      if (ownerUserId === undefined) {
        await prisma.installation.updateMany({
          where: { githubId: input.githubId },
          data: { accountLogin: input.accountLogin },
        });
        return;
      }
      await prisma.installation.upsert({
        where: { githubId: input.githubId },
        update: { accountLogin: input.accountLogin },
        create: {
          githubId: input.githubId,
          accountLogin: input.accountLogin,
          userId: ownerUserId,
        },
      });
    },

    async removeInstallation(githubId: number): Promise<void> {
      // deleteMany, not delete: a redelivered "deleted" event must not 500 on
      // a row that the first delivery already removed.
      await prisma.installation.deleteMany({ where: { githubId } });
    },
  };
}
