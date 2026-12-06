/**
 * Typed, validated environment configuration.
 *
 * Two rules drive this file:
 *
 *   1. Fail fast, and fail *once*. A misconfigured deploy should print every
 *      missing or malformed variable in a single message, not surface them one
 *      restart at a time.
 *   2. The parsed object carries secrets (the GitHub private key, the webhook
 *      secret, the Anthropic key). It is frozen, and it is never logged
 *      wholesale — use `describeConfig()` for anything that reaches a log line.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Public shape
// ---------------------------------------------------------------------------

export type NodeEnv = "development" | "test" | "production";

export type LogLevelName = "trace" | "debug" | "info" | "warn" | "error" | "fatal" | "silent";

export type SandboxProviderName = "docker" | "e2b";

export interface GitHubConfigSection {
  /** Numeric App id, kept as a string because that is what Octokit wants. */
  readonly appId: string;
  /** PEM, with real newlines. Never log this. */
  readonly privateKey: string;
  /** HMAC key for `X-Hub-Signature-256`. Never log this. */
  readonly webhookSecret: string;
}

export interface AnthropicConfigSection {
  /** Never log this. It is injected into the sandbox environment. */
  readonly apiKey: string;
}

export interface SandboxConfigSection {
  readonly provider: SandboxProviderName;
  readonly image: string;
  /** Fractional CPUs, e.g. 1.5. */
  readonly cpus: number;
  readonly memoryMb: number;
  readonly maxLifetimeSec: number;
  readonly idleTimeoutSec: number;
}

export interface Config {
  readonly nodeEnv: NodeEnv;
  readonly port: number;
  readonly logLevel: LogLevelName;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly github: GitHubConfigSection;
  readonly anthropic: AnthropicConfigSection;
  readonly sandbox: SandboxConfigSection;
}

/** Every variable this process reads, in the order it is reported. */
export const CONFIG_VARIABLES = [
  "NODE_ENV",
  "PORT",
  "LOG_LEVEL",
  "DATABASE_URL",
  "REDIS_URL",
  "GITHUB_APP_ID",
  "GITHUB_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "ANTHROPIC_API_KEY",
  "SANDBOX_PROVIDER",
  "SANDBOX_IMAGE",
  "SANDBOX_CPUS",
  "SANDBOX_MEMORY_MB",
  "SANDBOX_MAX_LIFETIME_SEC",
  "SANDBOX_IDLE_TIMEOUT_SEC",
] as const;

export const CONFIG_DEFAULTS = {
  NODE_ENV: "development",
  PORT: 3000,
  LOG_LEVEL: "info",
  SANDBOX_PROVIDER: "docker",
  /**
   * AUTHORITATIVE sandbox image name. This literal is the single source of
   * truth for every default in the codebase: `DEFAULT_SANDBOX_IMAGE` in
   * src/sandbox/image.ts and `defaultPipelineConfig()` in
   * src/worker/pipeline.ts both import it from here rather than restating it,
   * and the Makefile's `SANDBOX_IMAGE ?=` tag must match it. Changing it here
   * changes it everywhere except the Makefile; change the Makefile with it.
   */
  SANDBOX_IMAGE: "cloud-agent-sandbox:latest",
  SANDBOX_CPUS: 2,
  SANDBOX_MEMORY_MB: 2048,
  SANDBOX_MAX_LIFETIME_SEC: 3600,
  SANDBOX_IDLE_TIMEOUT_SEC: 300,
} as const;

/**
 * Thrown when the environment does not validate. `problems` holds one entry
 * per bad variable; the message lists all of them at once.
 */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      [
        `Invalid environment configuration (${problems.length} ${
          problems.length === 1 ? "problem" : "problems"
        }):`,
        ...problems.map((problem) => `  - ${problem}`),
        "Set these in .env or in the process environment, then start again.",
      ].join("\n"),
    );
    this.name = "ConfigError";
    this.problems = Object.freeze([...problems]);
  }
}

// ---------------------------------------------------------------------------
// Primitive parsers
// ---------------------------------------------------------------------------

/** Treat empty and whitespace-only values as absent, so `FOO=` means "unset". */
function blankToUndefined(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function withDefault<T>(fallback: T): (value: unknown) => unknown {
  return (value: unknown) => blankToUndefined(value) ?? fallback;
}

function requiredString(message: string): z.ZodEffects<z.ZodString, string, unknown> {
  return z.preprocess(
    blankToUndefined,
    z
      .string({ required_error: message, invalid_type_error: message })
      .min(1, { message }),
  ) as z.ZodEffects<z.ZodString, string, unknown>;
}

function urlVariable(message: string, protocols: readonly string[]): z.ZodTypeAny {
  return z.preprocess(
    blankToUndefined,
    z
      .string({ required_error: message, invalid_type_error: message })
      .min(1, { message })
      .refine((value) => protocols.some((protocol) => value.startsWith(protocol)), { message }),
  );
}

interface NumberVariableOptions {
  readonly message: string;
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
  readonly fallback?: number;
}

function numberVariable(options: NumberVariableOptions): z.ZodTypeAny {
  const { message, min, max, integer, fallback } = options;
  let schema = z
    .number({ required_error: message, invalid_type_error: message })
    .min(min, { message })
    .max(max, { message });
  if (integer) schema = schema.int({ message });

  return z.preprocess((value) => {
    const present = blankToUndefined(value);
    if (present === undefined) return fallback;
    if (typeof present !== "string") return present;
    // Number("") is 0 and Number("abc") is NaN; z.number() rejects NaN.
    return Number(present);
  }, schema);
}

function enumVariable<T extends readonly [string, ...string[]]>(
  values: T,
  message: string,
  fallback?: T[number],
): z.ZodTypeAny {
  const schema = z.enum(values, {
    errorMap: () => ({ message }),
  });
  return fallback === undefined
    ? z.preprocess(blankToUndefined, schema)
    : z.preprocess(withDefault(fallback), schema);
}

// ---------------------------------------------------------------------------
// GITHUB_PRIVATE_KEY
// ---------------------------------------------------------------------------

const PEM_PATTERN =
  /^-----BEGIN (?:RSA |ENCRYPTED |EC )?PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END (?:RSA |ENCRYPTED |EC )?PRIVATE KEY-----\s*$/;

/**
 * A PEM in a `.env` file is almost always a single line with literal `\n`
 * escapes, and is often wrapped in quotes the shell did not strip. Both are
 * normalised here so the deploy does not have to get the quoting exactly right.
 */
export function normalizePrivateKey(raw: string): string {
  let key = raw.trim();
  if (key.length >= 2) {
    const first = key[0];
    const last = key[key.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      key = key.slice(1, -1);
    }
  }
  key = key.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\r/g, "\n");
  key = key.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  key = key.trim();
  return key === "" ? key : `${key}\n`;
}

export function looksLikePrivateKey(value: string): boolean {
  return PEM_PATTERN.test(value);
}

const PRIVATE_KEY_MESSAGE =
  'must be a PEM private key: a "-----BEGIN PRIVATE KEY-----" block downloaded from the ' +
  'GitHub App settings page. Literal "\\n" escapes in .env are normalised for you.';

// ---------------------------------------------------------------------------
// The schema
// ---------------------------------------------------------------------------

const envSchema = z.object({
  NODE_ENV: enumVariable(
    ["development", "test", "production"],
    'must be "development", "test" or "production"',
    CONFIG_DEFAULTS.NODE_ENV,
  ),
  PORT: numberVariable({
    message: "must be an integer port between 1 and 65535",
    min: 1,
    max: 65535,
    integer: true,
    fallback: CONFIG_DEFAULTS.PORT,
  }),
  LOG_LEVEL: enumVariable(
    ["trace", "debug", "info", "warn", "error", "fatal", "silent"],
    'must be one of "trace", "debug", "info", "warn", "error", "fatal", "silent"',
    CONFIG_DEFAULTS.LOG_LEVEL,
  ),
  DATABASE_URL: urlVariable(
    "is required and must be a Postgres connection string starting with postgres:// or postgresql://",
    ["postgres://", "postgresql://"],
  ),
  REDIS_URL: urlVariable(
    "is required and must be a Redis connection string starting with redis:// or rediss://",
    ["redis://", "rediss://"],
  ),
  GITHUB_APP_ID: z.preprocess(
    blankToUndefined,
    z
      .string({
        required_error: "is required: the numeric App ID from the GitHub App settings page",
        invalid_type_error: "must be the numeric App ID from the GitHub App settings page",
      })
      .regex(/^\d+$/, {
        message: "must be the numeric App ID from the GitHub App settings page",
      }),
  ),
  GITHUB_PRIVATE_KEY: z.preprocess(
    blankToUndefined,
    z
      .string({
        required_error: `is required and ${PRIVATE_KEY_MESSAGE}`,
        invalid_type_error: PRIVATE_KEY_MESSAGE,
      })
      .min(1, { message: PRIVATE_KEY_MESSAGE })
      .transform(normalizePrivateKey)
      .refine(looksLikePrivateKey, { message: PRIVATE_KEY_MESSAGE }),
  ),
  GITHUB_WEBHOOK_SECRET: requiredString(
    "is required: the webhook secret configured on the GitHub App, used to verify X-Hub-Signature-256",
  ),
  ANTHROPIC_API_KEY: requiredString(
    "is required: the API key the agent loop uses from inside the sandbox",
  ),
  SANDBOX_PROVIDER: enumVariable(
    ["docker", "e2b"],
    'must be "docker" or "e2b"',
    CONFIG_DEFAULTS.SANDBOX_PROVIDER,
  ),
  SANDBOX_IMAGE: z.preprocess(
    withDefault(CONFIG_DEFAULTS.SANDBOX_IMAGE),
    z.string().min(1, { message: "must be a non-empty container image reference" }),
  ),
  SANDBOX_CPUS: numberVariable({
    message: "must be a number of CPUs greater than 0 and at most 64 (fractions are allowed)",
    min: 0.1,
    max: 64,
    integer: false,
    fallback: CONFIG_DEFAULTS.SANDBOX_CPUS,
  }),
  SANDBOX_MEMORY_MB: numberVariable({
    message: "must be an integer number of megabytes between 256 and 262144",
    min: 256,
    max: 262144,
    integer: true,
    fallback: CONFIG_DEFAULTS.SANDBOX_MEMORY_MB,
  }),
  SANDBOX_MAX_LIFETIME_SEC: numberVariable({
    message: "must be an integer number of seconds between 60 and 86400",
    min: 60,
    max: 86400,
    integer: true,
    fallback: CONFIG_DEFAULTS.SANDBOX_MAX_LIFETIME_SEC,
  }),
  SANDBOX_IDLE_TIMEOUT_SEC: numberVariable({
    message: "must be an integer number of seconds between 10 and 86400",
    min: 10,
    max: 86400,
    integer: true,
    fallback: CONFIG_DEFAULTS.SANDBOX_IDLE_TIMEOUT_SEC,
  }),
});

type ParsedEnv = z.infer<typeof envSchema>;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function formatIssues(issues: readonly z.ZodIssue[]): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const issue of issues) {
    const name = issue.path.length > 0 ? issue.path.join(".") : "(environment)";
    const line = `${name}: ${issue.message}`;
    if (seen.has(line)) continue;
    seen.add(line);
    problems.push(line);
  }
  // Report in declaration order so the message reads like the .env file.
  const order = new Map<string, number>(CONFIG_VARIABLES.map((name, index) => [name, index]));
  return problems.sort((a, b) => {
    const left = order.get(a.slice(0, a.indexOf(":"))) ?? Number.MAX_SAFE_INTEGER;
    const right = order.get(b.slice(0, b.indexOf(":"))) ?? Number.MAX_SAFE_INTEGER;
    return left - right;
  });
}

function shape(env: ParsedEnv): Config {
  return {
    nodeEnv: env.NODE_ENV as NodeEnv,
    port: env.PORT as number,
    logLevel: env.LOG_LEVEL as LogLevelName,
    databaseUrl: env.DATABASE_URL as string,
    redisUrl: env.REDIS_URL as string,
    github: {
      appId: env.GITHUB_APP_ID as string,
      privateKey: env.GITHUB_PRIVATE_KEY as string,
      webhookSecret: env.GITHUB_WEBHOOK_SECRET,
    },
    anthropic: {
      apiKey: env.ANTHROPIC_API_KEY,
    },
    sandbox: {
      provider: env.SANDBOX_PROVIDER as SandboxProviderName,
      image: env.SANDBOX_IMAGE as string,
      cpus: env.SANDBOX_CPUS as number,
      memoryMb: env.SANDBOX_MEMORY_MB as number,
      maxLifetimeSec: env.SANDBOX_MAX_LIFETIME_SEC as number,
      idleTimeoutSec: env.SANDBOX_IDLE_TIMEOUT_SEC as number,
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Validate an environment. Throws `ConfigError` naming every problem at once.
 * Pure: pass an explicit environment in tests rather than mutating `process.env`.
 */
export function parseConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(formatIssues(result.error.issues));
  }
  const config = shape(result.data);
  if (config.sandbox.idleTimeoutSec > config.sandbox.maxLifetimeSec) {
    throw new ConfigError([
      "SANDBOX_IDLE_TIMEOUT_SEC: must not exceed SANDBOX_MAX_LIFETIME_SEC, " +
        `got ${config.sandbox.idleTimeoutSec} > ${config.sandbox.maxLifetimeSec}`,
    ]);
  }
  return deepFreeze(config);
}

let cached: Config | undefined;

/**
 * The process-wide config, parsed once. Call this at the top of an entrypoint
 * so a bad environment stops the process before anything opens a socket.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  cached ??= parseConfig(env);
  return cached;
}

/** Test seam. Drops the memoised config so the next `loadConfig()` reparses. */
export function resetConfigCache(): void {
  cached = undefined;
}

/**
 * A log-safe view. The real `Config` holds three secrets and must never be
 * passed to a logger; this is what goes in the boot line instead.
 */
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    nodeEnv: config.nodeEnv,
    port: config.port,
    logLevel: config.logLevel,
    databaseHost: hostOf(config.databaseUrl),
    redisHost: hostOf(config.redisUrl),
    githubAppId: config.github.appId,
    sandbox: { ...config.sandbox },
  };
}

function hostOf(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    return url.port === "" ? url.hostname : `${url.hostname}:${url.port}`;
  } catch {
    return "(unparseable)";
  }
}
