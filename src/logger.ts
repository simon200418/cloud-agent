/**
 * Logging, with secret redaction treated as a feature rather than a courtesy.
 *
 * Three secrets pass through this process — the GitHub App private key, the
 * webhook secret and the Anthropic key — plus a short-lived installation token
 * per run, which is embedded in a clone URL and therefore lands in git output.
 * A leak into a log line is a named risk for this project, so redaction runs on
 * three independent layers:
 *
 *   1. `redact` paths, for the well-known shapes (`req.headers.authorization`).
 *   2. A key scrubber that walks every logged object and blanks any field whose
 *      name reads as a credential (`token`, `githubToken`, `clientSecret`, …),
 *      while deliberately sparing counters like `inputTokens`.
 *   3. A value scrubber: secrets registered with `registerSecret()` are
 *      replaced wherever their literal text appears, including inside a message
 *      string, a stack trace or a URL.
 *
 * Layer 3 is the one that catches the cases nobody predicted.
 */

import { pino, type DestinationStream, type Logger, type LoggerOptions } from "pino";

export const REDACTED = "[redacted]";

/** Minimum length for a registered secret, so a short value cannot blank logs. */
const MIN_SECRET_LENGTH = 8;

/** How deep the scrubber walks before it gives up and returns a placeholder. */
const MAX_DEPTH = 8;

/**
 * Paths handed to pino's own redaction. Keys that can appear anywhere are also
 * covered by the key scrubber below; these entries make the common shapes fast
 * and explicit.
 */
export const REDACT_PATHS: readonly string[] = [
  "GITHUB_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "ANTHROPIC_API_KEY",
  "token",
  "authorization",
  "password",
  "secret",
  "*.GITHUB_PRIVATE_KEY",
  "*.GITHUB_WEBHOOK_SECRET",
  "*.ANTHROPIC_API_KEY",
  "*.token",
  "*.authorization",
  "*.password",
  "*.secret",
  "env",
  "headers.authorization",
  "headers.cookie",
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers['set-cookie']",
];

// ---------------------------------------------------------------------------
// Key-based redaction
// ---------------------------------------------------------------------------

/** Exactly these normalised key names are always redacted. */
const SECRET_KEYS = new Set([
  "authorization",
  "auth",
  "bearer",
  "cookie",
  "setcookie",
  "credential",
  "credentials",
  "password",
  "passwd",
  "pat",
  "secret",
  "token",
  "apikey",
  "privatekey",
  "githubprivatekey",
  "githubwebhooksecret",
  "anthropicapikey",
]);

/** Any key ending in one of these is redacted, e.g. `githubToken`. */
const SECRET_SUFFIXES = ["token", "secret", "password", "apikey", "privatekey", "credentials"];

/**
 * Keys ending in one of these are kept. `inputTokens` and `outputTokens` are
 * part of `AgentRunResult` and are counters, not credentials.
 */
const SAFE_SUFFIXES = ["tokens", "tokencount", "tokenusage", "secrets"];

function normalizeKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

export function isSecretKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (normalized === "") return false;
  if (SECRET_KEYS.has(normalized)) return true;
  if (SAFE_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return false;
  return SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

// ---------------------------------------------------------------------------
// Value-based redaction
// ---------------------------------------------------------------------------

const knownSecrets = new Set<string>();

/**
 * Register a literal secret value. Every later log line has its text replaced
 * wherever it appears, however it got there. Call this for the config secrets
 * at boot, and for each installation token as it is minted.
 */
export function registerSecret(value: string | null | undefined): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length < MIN_SECRET_LENGTH) return;
  knownSecrets.add(trimmed);
  // A PEM is usually transported with escaped newlines; register both forms.
  if (trimmed.includes("\n")) knownSecrets.add(trimmed.replace(/\n/g, "\\n"));
}

/** Test seam. */
export function clearRegisteredSecrets(): void {
  knownSecrets.clear();
}

export function scrubString(value: string): string {
  let out = value;
  for (const secret of knownSecrets) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out;
}

function scrubError(error: Error): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: error.name,
    message: scrubString(error.message),
  };
  if (typeof error.stack === "string") out.stack = scrubString(error.stack);
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined) out.cause = scrubValue(cause, 1, new WeakSet());
  return out;
}

function scrubValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubString(value);
  if (typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[depth-limited]";

  const object = value as object;
  if (seen.has(object)) return "[circular]";
  seen.add(object);

  if (value instanceof Error) return scrubError(value);
  if (value instanceof Date || value instanceof RegExp) return value;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1, seen));
  if (value instanceof Map || value instanceof Set) return `[${value.constructor.name}]`;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return "[Buffer]";

  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKey(key) ? REDACTED : scrubValue(nested, depth + 1, seen);
  }
  return out;
}

/** Deep-copy `value` with secret keys blanked and secret values replaced. */
export function scrub(value: unknown): unknown {
  return scrubValue(value, 0, new WeakSet());
}

// ---------------------------------------------------------------------------
// Logger construction
// ---------------------------------------------------------------------------

export interface CreateLoggerOptions {
  readonly level?: string;
  /** Goes on every line as `name`, e.g. "api" or "worker". */
  readonly name?: string;
  readonly base?: Record<string, unknown>;
  /** Escape hatch for tests: write somewhere other than stdout. */
  readonly destination?: DestinationStream;
}

export function loggerOptions(options: CreateLoggerOptions = {}): LoggerOptions {
  const base: Record<string, unknown> = { ...(options.base ?? {}) };
  if (options.name !== undefined) base.name = options.name;

  return {
    level: options.level ?? "info",
    base: Object.keys(base).length > 0 ? base : undefined,
    redact: { paths: [...REDACT_PATHS], censor: REDACTED, remove: false },
    hooks: {
      logMethod(args, method) {
        const scrubbed = args.map((argument) => scrub(argument));
        method.apply(this, scrubbed as Parameters<typeof method>);
      },
    },
  };
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const opts = loggerOptions(options);
  return options.destination === undefined ? pino(opts) : pino(opts, options.destination);
}

export type { Logger };
