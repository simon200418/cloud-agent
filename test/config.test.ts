/**
 * Config validation and log redaction.
 *
 * These two belong together: both exist to stop a deploy from silently doing
 * the wrong thing with a secret. Config refuses to start without one; the
 * logger refuses to print one.
 */

import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { describe, it, beforeEach } from "node:test";

import {
  CONFIG_DEFAULTS,
  ConfigError,
  loadConfig,
  looksLikePrivateKey,
  normalizePrivateKey,
  parseConfig,
  resetConfigCache,
  describeConfig,
} from "../src/config.js";
import {
  REDACTED,
  clearRegisteredSecrets,
  createLogger,
  isSecretKey,
  registerSecret,
  scrub,
} from "../src/logger.js";

// A real-shaped PEM. Not a key: the body is filler, the envelope is what the
// validator looks at.
const PEM_BODY = "MIIEowIBAAKCAQEAuZ3k1a2b3c4d5e6f7g8h9i0jKLMNOPqrstuvwxyz0123456789";
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`;

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string> = {
    DATABASE_URL: "postgresql://agent:pw@localhost:5432/cloud_agent",
    REDIS_URL: "redis://localhost:6379",
    GITHUB_APP_ID: "1234567",
    GITHUB_PRIVATE_KEY: PEM,
    GITHUB_WEBHOOK_SECRET: "a-webhook-secret",
    ANTHROPIC_API_KEY: "sk-ant-test-key",
  };
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function problemsOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    parseConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
    return error.problems;
  }
  assert.fail("expected parseConfig to throw");
}

function namesOf(problems: readonly string[]): string[] {
  return problems.map((problem) => problem.slice(0, problem.indexOf(":")));
}

// ---------------------------------------------------------------------------

describe("parseConfig — happy path and defaults", () => {
  it("parses a minimal valid environment", () => {
    const config = parseConfig(validEnv());
    assert.equal(config.databaseUrl, "postgresql://agent:pw@localhost:5432/cloud_agent");
    assert.equal(config.github.appId, "1234567");
    assert.equal(config.github.webhookSecret, "a-webhook-secret");
    assert.equal(config.anthropic.apiKey, "sk-ant-test-key");
  });

  it("applies every documented default", () => {
    const config = parseConfig(validEnv());
    assert.equal(config.nodeEnv, CONFIG_DEFAULTS.NODE_ENV);
    assert.equal(config.port, CONFIG_DEFAULTS.PORT);
    assert.equal(config.logLevel, CONFIG_DEFAULTS.LOG_LEVEL);
    assert.equal(config.sandbox.provider, CONFIG_DEFAULTS.SANDBOX_PROVIDER);
    assert.equal(config.sandbox.image, CONFIG_DEFAULTS.SANDBOX_IMAGE);
    assert.equal(config.sandbox.cpus, CONFIG_DEFAULTS.SANDBOX_CPUS);
    assert.equal(config.sandbox.memoryMb, CONFIG_DEFAULTS.SANDBOX_MEMORY_MB);
    assert.equal(config.sandbox.maxLifetimeSec, CONFIG_DEFAULTS.SANDBOX_MAX_LIFETIME_SEC);
    assert.equal(config.sandbox.idleTimeoutSec, CONFIG_DEFAULTS.SANDBOX_IDLE_TIMEOUT_SEC);
  });

  it("treats an empty value as unset and falls back to the default", () => {
    const config = parseConfig(validEnv({ PORT: "", SANDBOX_PROVIDER: "   " }));
    assert.equal(config.port, CONFIG_DEFAULTS.PORT);
    assert.equal(config.sandbox.provider, CONFIG_DEFAULTS.SANDBOX_PROVIDER);
  });

  it("coerces numeric variables and accepts fractional CPUs", () => {
    const config = parseConfig(
      validEnv({ PORT: "8080", SANDBOX_CPUS: "1.5", SANDBOX_MEMORY_MB: "4096" }),
    );
    assert.equal(config.port, 8080);
    assert.equal(config.sandbox.cpus, 1.5);
    assert.equal(config.sandbox.memoryMb, 4096);
  });

  it("freezes the config, including nested sections", () => {
    const config = parseConfig(validEnv());
    assert.ok(Object.isFrozen(config));
    assert.ok(Object.isFrozen(config.github));
    assert.ok(Object.isFrozen(config.sandbox));
    assert.throws(() => {
      (config as { port: number }).port = 9999;
    });
  });

  it("ignores unrelated environment variables", () => {
    const config = parseConfig(validEnv({ HOME: "/root", UNRELATED: "x" }));
    assert.equal(config.port, CONFIG_DEFAULTS.PORT);
  });
});

describe("parseConfig — validation failures", () => {
  it("reports every missing variable in one error", () => {
    const problems = problemsOf({});
    assert.deepEqual(namesOf(problems), [
      "DATABASE_URL",
      "REDIS_URL",
      "GITHUB_APP_ID",
      "GITHUB_PRIVATE_KEY",
      "GITHUB_WEBHOOK_SECRET",
      "ANTHROPIC_API_KEY",
    ]);
  });

  it("names every bad variable at once rather than one per restart", () => {
    const problems = problemsOf(
      validEnv({
        DATABASE_URL: "mysql://localhost/x",
        PORT: "not-a-number",
        SANDBOX_PROVIDER: "firecracker",
        GITHUB_APP_ID: "my-app",
      }),
    );
    assert.deepEqual(namesOf(problems).sort(), [
      "DATABASE_URL",
      "GITHUB_APP_ID",
      "PORT",
      "SANDBOX_PROVIDER",
    ]);
  });

  it("puts all problems in the thrown message", () => {
    try {
      parseConfig({});
      assert.fail("expected a throw");
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /DATABASE_URL/);
      assert.match(error.message, /ANTHROPIC_API_KEY/);
      assert.match(error.message, /6 problems/);
    }
  });

  it("rejects a non-Postgres DATABASE_URL", () => {
    const problems = problemsOf(validEnv({ DATABASE_URL: "http://localhost/db" }));
    assert.deepEqual(namesOf(problems), ["DATABASE_URL"]);
  });

  it("rejects a non-Redis REDIS_URL", () => {
    const problems = problemsOf(validEnv({ REDIS_URL: "localhost:6379" }));
    assert.deepEqual(namesOf(problems), ["REDIS_URL"]);
  });

  it("rejects an out-of-range port", () => {
    assert.deepEqual(namesOf(problemsOf(validEnv({ PORT: "0" }))), ["PORT"]);
    assert.deepEqual(namesOf(problemsOf(validEnv({ PORT: "70000" }))), ["PORT"]);
    assert.deepEqual(namesOf(problemsOf(validEnv({ PORT: "3000.5" }))), ["PORT"]);
  });

  it("rejects an unknown NODE_ENV, LOG_LEVEL or SANDBOX_PROVIDER", () => {
    assert.deepEqual(namesOf(problemsOf(validEnv({ NODE_ENV: "staging" }))), ["NODE_ENV"]);
    assert.deepEqual(namesOf(problemsOf(validEnv({ LOG_LEVEL: "verbose" }))), ["LOG_LEVEL"]);
    assert.deepEqual(namesOf(problemsOf(validEnv({ SANDBOX_PROVIDER: "e2B" }))), [
      "SANDBOX_PROVIDER",
    ]);
  });

  it("rejects a non-numeric GITHUB_APP_ID", () => {
    assert.deepEqual(namesOf(problemsOf(validEnv({ GITHUB_APP_ID: "Iv1.abc123" }))), [
      "GITHUB_APP_ID",
    ]);
  });

  it("rejects sandbox limits outside their range", () => {
    assert.deepEqual(namesOf(problemsOf(validEnv({ SANDBOX_CPUS: "0" }))), ["SANDBOX_CPUS"]);
    assert.deepEqual(namesOf(problemsOf(validEnv({ SANDBOX_MEMORY_MB: "64" }))), [
      "SANDBOX_MEMORY_MB",
    ]);
    assert.deepEqual(namesOf(problemsOf(validEnv({ SANDBOX_MAX_LIFETIME_SEC: "5" }))), [
      "SANDBOX_MAX_LIFETIME_SEC",
    ]);
    assert.deepEqual(namesOf(problemsOf(validEnv({ SANDBOX_IDLE_TIMEOUT_SEC: "1" }))), [
      "SANDBOX_IDLE_TIMEOUT_SEC",
    ]);
  });

  it("rejects an idle timeout longer than the hard lifetime", () => {
    const problems = problemsOf(
      validEnv({ SANDBOX_MAX_LIFETIME_SEC: "600", SANDBOX_IDLE_TIMEOUT_SEC: "900" }),
    );
    assert.deepEqual(namesOf(problems), ["SANDBOX_IDLE_TIMEOUT_SEC"]);
  });

  it("rejects an empty required string", () => {
    assert.deepEqual(namesOf(problemsOf(validEnv({ GITHUB_WEBHOOK_SECRET: "   " }))), [
      "GITHUB_WEBHOOK_SECRET",
    ]);
  });
});

describe("GITHUB_PRIVATE_KEY", () => {
  it("normalises literal \\n escapes from a .env file", () => {
    const escaped = PEM.replace(/\n/g, "\\n");
    const config = parseConfig(validEnv({ GITHUB_PRIVATE_KEY: escaped }));
    assert.ok(config.github.privateKey.startsWith("-----BEGIN RSA PRIVATE KEY-----\n"));
    assert.ok(config.github.privateKey.includes(PEM_BODY));
    assert.ok(!config.github.privateKey.includes("\\n"));
  });

  it("strips surrounding quotes the shell left behind", () => {
    const quoted = `"${PEM.replace(/\n/g, "\\n")}"`;
    const config = parseConfig(validEnv({ GITHUB_PRIVATE_KEY: quoted }));
    assert.ok(looksLikePrivateKey(config.github.privateKey));
  });

  it("normalises CRLF", () => {
    const crlf = PEM.replace(/\n/g, "\r\n");
    const config = parseConfig(validEnv({ GITHUB_PRIVATE_KEY: crlf }));
    assert.ok(!config.github.privateKey.includes("\r"));
    assert.ok(looksLikePrivateKey(config.github.privateKey));
  });

  it("accepts a PKCS#8 envelope as well as PKCS#1", () => {
    const pkcs8 = `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`;
    assert.ok(looksLikePrivateKey(normalizePrivateKey(pkcs8)));
  });

  it("rejects anything that is not a PEM block", () => {
    assert.deepEqual(namesOf(problemsOf(validEnv({ GITHUB_PRIVATE_KEY: PEM_BODY }))), [
      "GITHUB_PRIVATE_KEY",
    ]);
    assert.deepEqual(
      namesOf(problemsOf(validEnv({ GITHUB_PRIVATE_KEY: "/etc/secrets/app.pem" }))),
      ["GITHUB_PRIVATE_KEY"],
    );
  });

  it("rejects a public key offered in its place", () => {
    const pub = `-----BEGIN PUBLIC KEY-----\n${PEM_BODY}\n-----END PUBLIC KEY-----`;
    assert.deepEqual(namesOf(problemsOf(validEnv({ GITHUB_PRIVATE_KEY: pub }))), [
      "GITHUB_PRIVATE_KEY",
    ]);
  });
});

describe("loadConfig and describeConfig", () => {
  beforeEach(() => {
    resetConfigCache();
  });

  it("memoises", () => {
    const first = loadConfig(validEnv());
    const second = loadConfig(validEnv({ PORT: "9999" }));
    assert.equal(first, second);
  });

  it("reparses after resetConfigCache", () => {
    const first = loadConfig(validEnv());
    resetConfigCache();
    const second = loadConfig(validEnv({ PORT: "9999" }));
    assert.notEqual(first, second);
    assert.equal(second.port, 9999);
  });

  it("describeConfig exposes no secret", () => {
    const config = parseConfig(validEnv());
    const described = JSON.stringify(describeConfig(config));
    assert.ok(!described.includes(PEM_BODY));
    assert.ok(!described.includes("a-webhook-secret"));
    assert.ok(!described.includes("sk-ant-test-key"));
    assert.ok(!described.includes("pw@"));
    assert.match(described, /localhost:5432/);
  });
});

// ---------------------------------------------------------------------------
// Logger redaction
// ---------------------------------------------------------------------------

function capture(): { lines: () => unknown[]; stream: Writable } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback): void {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as unknown),
  };
}

describe("isSecretKey", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
  });

  it("flags credential-shaped keys", () => {
    for (const key of [
      "token",
      "Token",
      "authorization",
      "Authorization",
      "password",
      "secret",
      "apiKey",
      "api_key",
      "privateKey",
      "githubToken",
      "installationToken",
      "accessToken",
      "refresh_token",
      "clientSecret",
      "webhook_secret",
      "GITHUB_PRIVATE_KEY",
      "GITHUB_WEBHOOK_SECRET",
      "ANTHROPIC_API_KEY",
      "cookie",
      "set-cookie",
      "credentials",
    ]) {
      assert.ok(isSecretKey(key), `expected ${key} to be treated as a secret`);
    }
  });

  it("spares token counters and ordinary fields", () => {
    for (const key of [
      "inputTokens",
      "outputTokens",
      "tokenCount",
      "runId",
      "repoFullName",
      "status",
      "message",
      "image",
    ]) {
      assert.ok(!isSecretKey(key), `expected ${key} to be kept`);
    }
  });
});

describe("logger redaction", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
  });

  it("blanks secret-named fields at any depth", () => {
    const out = scrub({
      runId: "r1",
      inputTokens: 42,
      checkout: { cloneUrl: "https://github.com/x/y.git", token: "ghs_live_token_value" },
      deep: { a: { b: { githubToken: "ghs_other" } } },
    }) as Record<string, unknown>;

    const serialized = JSON.stringify(out);
    assert.ok(!serialized.includes("ghs_live_token_value"));
    assert.ok(!serialized.includes("ghs_other"));
    assert.match(serialized, /"inputTokens":42/);
    assert.match(serialized, /"runId":"r1"/);
  });

  it("replaces a registered secret wherever its text appears", () => {
    registerSecret("ghs_abcdef1234567890");
    const out = scrub({
      message: "git clone https://x-access-token:ghs_abcdef1234567890@github.com/o/r.git",
      nested: ["prefix ghs_abcdef1234567890 suffix"],
    });
    const serialized = JSON.stringify(out);
    assert.ok(!serialized.includes("ghs_abcdef1234567890"));
    assert.ok(serialized.includes(REDACTED));
  });

  it("ignores secrets too short to be meaningful", () => {
    registerSecret("abc");
    assert.equal(scrub("abc def"), "abc def");
  });

  it("registers both the real and the escaped form of a PEM", () => {
    const key = normalizePrivateKey(PEM);
    registerSecret(key);
    assert.ok(!String(scrub(`key=${key}`)).includes(PEM_BODY));
    assert.ok(!String(scrub(`key=${key.replace(/\n/g, "\\n")}`)).includes(PEM_BODY));
  });

  it("scrubs error messages and stacks", () => {
    registerSecret("sk-ant-super-secret-value");
    const error = new Error("auth failed for sk-ant-super-secret-value");
    const out = scrub({ err: error }) as { err: Record<string, unknown> };
    assert.equal(out.err.message, `auth failed for ${REDACTED}`);
    assert.ok(!String(out.err.stack).includes("sk-ant-super-secret-value"));
  });

  it("survives cycles and does not recurse forever", () => {
    const cyclic: Record<string, unknown> = { name: "a" };
    cyclic.self = cyclic;
    const out = JSON.stringify(scrub(cyclic));
    assert.match(out, /circular/);
  });

  it("keeps secrets out of what pino actually writes", () => {
    registerSecret("ghs_installation_token_01");
    registerSecret("sk-ant-key-value-01");
    const sink = capture();
    const logger = createLogger({ level: "debug", name: "test", destination: sink.stream });

    logger.info(
      {
        token: "ghs_installation_token_01",
        env: { ANTHROPIC_API_KEY: "sk-ant-key-value-01" },
        checkout: { cloneUrl: "https://x-access-token:ghs_installation_token_01@github.com/o/r" },
        usage: { inputTokens: 10, outputTokens: 20 },
      },
      "clone finished with sk-ant-key-value-01 in the message",
    );

    const written = JSON.stringify(sink.lines());
    assert.ok(!written.includes("ghs_installation_token_01"), written);
    assert.ok(!written.includes("sk-ant-key-value-01"), written);
    assert.match(written, /"inputTokens":10/);
    assert.match(written, /"name":"test"/);
  });

  it("writes a usable line when nothing needs redacting", () => {
    const sink = capture();
    const logger = createLogger({ level: "info", destination: sink.stream });
    logger.info({ runId: "run_1" }, "queued");
    const [line] = sink.lines() as Array<Record<string, unknown>>;
    assert.equal(line?.msg, "queued");
    assert.equal(line?.runId, "run_1");
  });
});
