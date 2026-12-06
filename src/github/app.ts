/**
 * GitHub App authentication.
 *
 * We use a GitHub App rather than a personal access token on purpose:
 * installation tokens are scoped to the repositories the user installed on
 * and expire after ~1 hour, so a leaked token has a small blast radius and
 * a short life. The cost is that every call needs a fresh-enough token,
 * which is what `InstallationTokenCache` is for.
 */

import { createAppAuth } from "@octokit/auth-app";

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

export const REDACTED = "[REDACTED]";

/** Shapes of GitHub credentials, redacted even if never registered. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /v1\.[a-f0-9]{40,}/g,
  /x-access-token:[^@\s/]+@/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/**
 * Remembers live secrets so they can be stripped from anything that might be
 * logged or thrown. Registration is cheap; forgetting on expiry keeps the set
 * from growing without bound.
 */
export class SecretRegistry {
  readonly #secrets = new Set<string>();

  /** Short strings are ignored: redacting them would mangle normal text. */
  remember(secret: string): void {
    if (secret.length >= 8) this.#secrets.add(secret);
  }

  forget(secret: string): void {
    this.#secrets.delete(secret);
  }

  clear(): void {
    this.#secrets.clear();
  }

  get size(): number {
    return this.#secrets.size;
  }

  redact(value: unknown): string {
    let text = stringify(value);
    for (const secret of this.#secrets) {
      if (secret.length === 0) continue;
      text = text.split(secret).join(REDACTED);
    }
    for (const pattern of TOKEN_PATTERNS) {
      text = text.replace(pattern, (match) =>
        match.startsWith("x-access-token:") ? `x-access-token:${REDACTED}@` : REDACTED,
      );
    }
    return text;
  }
}

/** Process-wide registry. Every minted installation token lands here. */
export const secrets = new SecretRegistry();

/**
 * Turn anything into a string with every known secret stripped.
 * Use this on EVERY path that logs, throws or renders GitHub data.
 */
export function redact(value: unknown): string {
  return secrets.redact(value);
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    const cause = value.cause === undefined ? "" : ` (cause: ${stringify(value.cause)})`;
    return `${value.name}: ${value.message}${cause}`;
  }
  if (value === null || value === undefined) return String(value);
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
  return String(value);
}

/** An error whose message is guaranteed to carry no secret. */
export class GitHubError extends Error {
  override name = "GitHubError";

  constructor(message: string, options?: { cause?: unknown }) {
    super(redact(message));
    if (options?.cause !== undefined) {
      // The raw cause may hold a token; keep only a redacted summary.
      this.cause = new Error(redact(options.cause));
    }
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface GitHubConfig {
  readonly appId: string;
  readonly privateKey: string;
  readonly webhookSecret: string;
}

const REQUIRED_VARS = ["GITHUB_APP_ID", "GITHUB_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET"] as const;

/**
 * Read the GitHub App config from the environment, failing loudly at startup
 * rather than at the first webhook two hours later.
 */
export function loadGitHubConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GitHubConfig {
  for (const name of REQUIRED_VARS) {
    const value = env[name];
    if (value === undefined || value.trim() === "") {
      throw new GitHubError(
        `Missing required environment variable ${name}. ` +
          `The GitHub integration needs ${REQUIRED_VARS.join(", ")}. ` +
          `Set ${name} from your GitHub App's settings page and restart.`,
      );
    }
  }

  const appId = env.GITHUB_APP_ID as string;
  const privateKey = normalizePrivateKey(env.GITHUB_PRIVATE_KEY as string);
  const webhookSecret = env.GITHUB_WEBHOOK_SECRET as string;

  if (!/^\d+$/.test(appId.trim())) {
    throw new GitHubError(
      `GITHUB_APP_ID must be the numeric App ID from your GitHub App settings, got ${JSON.stringify(appId)}.`,
    );
  }
  if (!privateKey.includes("PRIVATE KEY")) {
    throw new GitHubError(
      "GITHUB_PRIVATE_KEY must be the PEM contents of your GitHub App private key " +
        '(it starts with "-----BEGIN RSA PRIVATE KEY-----"). ' +
        "Newlines may be escaped as \\n.",
    );
  }

  secrets.remember(privateKey);
  secrets.remember(webhookSecret);

  return { appId: appId.trim(), privateKey, webhookSecret };
}

/** Env vars cannot hold real newlines portably; accept the escaped form. */
function normalizePrivateKey(raw: string): string {
  const unquoted = raw.replace(/^"(.*)"$/s, "$1");
  return unquoted.includes("\\n") ? unquoted.replace(/\\n/g, "\n") : unquoted;
}

// ---------------------------------------------------------------------------
// Installation tokens
// ---------------------------------------------------------------------------

export interface MintedToken {
  readonly token: string;
  /** ISO 8601, as GitHub returns it. */
  readonly expiresAt: string;
}

export type TokenMinter = (installationId: number) => Promise<MintedToken>;

/** The real minter: signs a JWT with the app key and exchanges it for a token. */
export function createAppTokenMinter(config: GitHubConfig): TokenMinter {
  const auth = createAppAuth({ appId: config.appId, privateKey: config.privateKey });

  return async (installationId: number): Promise<MintedToken> => {
    try {
      const result = await auth({ type: "installation", installationId });
      return { token: result.token, expiresAt: result.expiresAt };
    } catch (error: unknown) {
      throw new GitHubError(
        `Could not mint an installation token for installation ${installationId}. ` +
          "Check that the app is still installed and that GITHUB_APP_ID matches GITHUB_PRIVATE_KEY.",
        { cause: error },
      );
    }
  };
}

/** Refresh this long before the stated expiry so no request races the clock. */
export const TOKEN_SAFETY_MARGIN_MS = 5 * 60 * 1000;

interface CacheEntry {
  readonly token: string;
  readonly usableUntil: number;
}

export interface TokenCacheOptions {
  readonly safetyMarginMs?: number;
  readonly now?: () => number;
}

/**
 * In-memory cache of installation tokens, keyed by installation id.
 * Tokens live ~1 hour; we drop them `safetyMarginMs` early.
 */
export class InstallationTokenCache {
  readonly #mint: TokenMinter;
  readonly #safetyMarginMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<number, CacheEntry>();
  readonly #inflight = new Map<number, Promise<string>>();

  constructor(mint: TokenMinter, options: TokenCacheOptions = {}) {
    this.#mint = mint;
    this.#safetyMarginMs = options.safetyMarginMs ?? TOKEN_SAFETY_MARGIN_MS;
    this.#now = options.now ?? Date.now;
  }

  async get(installationId: number): Promise<string> {
    const cached = this.#entries.get(installationId);
    if (cached !== undefined && this.#now() < cached.usableUntil) return cached.token;

    const pending = this.#inflight.get(installationId);
    if (pending !== undefined) return pending;

    const request = this.#refresh(installationId).finally(() => {
      this.#inflight.delete(installationId);
    });
    this.#inflight.set(installationId, request);
    return request;
  }

  /** Drop a token, e.g. after GitHub answered 401 with it. */
  invalidate(installationId: number): void {
    const entry = this.#entries.get(installationId);
    if (entry !== undefined) {
      secrets.forget(entry.token);
      this.#entries.delete(installationId);
    }
  }

  async #refresh(installationId: number): Promise<string> {
    const minted = await this.#mint(installationId);
    const expiresAt = Date.parse(minted.expiresAt);
    const usableUntil = Number.isNaN(expiresAt)
      ? this.#now() + this.#safetyMarginMs
      : expiresAt - this.#safetyMarginMs;

    this.invalidate(installationId);
    secrets.remember(minted.token);
    this.#entries.set(installationId, { token: minted.token, usableUntil });
    return minted.token;
  }
}
