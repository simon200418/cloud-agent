/**
 * Webhook verification and parsing.
 *
 * The signature check is the trust boundary of the whole service: anything
 * that gets past it is treated as GitHub speaking. So the comparison is
 * timing-safe, the raw body is used verbatim (never re-serialized JSON), and
 * an unverified payload is rejected before it is even parsed.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { GitHubError } from "./app.js";

export const SIGNATURE_HEADER = "x-hub-signature-256";
export const EVENT_HEADER = "x-github-event";

export class WebhookVerificationError extends GitHubError {
  override name = "WebhookVerificationError";
}

/** Exactly the bytes GitHub sent. Re-stringified JSON will not verify. */
export type RawBody = string | Buffer;

/**
 * Constant-time check of the `x-hub-signature-256` header.
 * Returns false rather than throwing so callers can log one uniform rejection.
 */
export function verifySignature(
  secret: string,
  body: RawBody,
  signatureHeader: string | undefined | null,
): boolean {
  if (typeof signatureHeader !== "string" || secret === "") return false;

  const received = signatureHeader.trim();
  if (!received.startsWith("sha256=")) return false;

  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

  const receivedBytes = Buffer.from(received, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  // timingSafeEqual throws on a length mismatch, which would itself leak a bit.
  if (receivedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(receivedBytes, expectedBytes);
}

/** The signature a given body should carry. Used by tests and local replay. */
export function signPayload(secret: string, body: RawBody): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export interface InstallationCreated {
  readonly kind: "installation.created";
  readonly installationId: number;
  readonly accountLogin: string;
  /** "all" or "selected", as GitHub reports it. */
  readonly repositorySelection: string;
  readonly repositories: readonly string[];
  readonly senderLogin: string;
}

export interface InstallationDeleted {
  readonly kind: "installation.deleted";
  readonly installationId: number;
  readonly accountLogin: string;
  readonly senderLogin: string;
}

/** Verified, but not an event this service acts on. */
export interface IgnoredEvent {
  readonly kind: "ignored";
  readonly event: string;
  readonly action: string | null;
}

export type WebhookResult = InstallationCreated | InstallationDeleted | IgnoredEvent;

export interface WebhookDelivery {
  readonly secret: string;
  readonly body: RawBody;
  readonly signature: string | undefined | null;
  /** Value of the `x-github-event` header. */
  readonly event: string | undefined | null;
}

/**
 * Verify, then parse. Throws `WebhookVerificationError` for anything that
 * fails the HMAC check or is not parseable JSON; the caller answers 401.
 */
export function parseInstallationWebhook(delivery: WebhookDelivery): WebhookResult {
  if (!verifySignature(delivery.secret, delivery.body, delivery.signature)) {
    throw new WebhookVerificationError(
      `Rejected webhook delivery: the ${SIGNATURE_HEADER} header is missing or does not match ` +
        "GITHUB_WEBHOOK_SECRET. Check the secret configured on the GitHub App.",
    );
  }

  const event = typeof delivery.event === "string" ? delivery.event : "";
  const payload = parseJson(delivery.body);

  if (event !== "installation") {
    return { kind: "ignored", event: event === "" ? "unknown" : event, action: readAction(payload) };
  }

  const action = readAction(payload);
  if (action !== "created" && action !== "deleted") {
    return { kind: "ignored", event, action };
  }

  const installation = readObject(payload, "installation");
  const installationId = readNumber(installation, "id");
  if (installationId === null) {
    throw new WebhookVerificationError(
      "Rejected webhook delivery: the installation event carried no numeric installation.id.",
    );
  }

  const accountLogin = readString(readObject(installation, "account"), "login") ?? "unknown";
  const senderLogin = readString(readObject(payload, "sender"), "login") ?? "unknown";

  if (action === "deleted") {
    return { kind: "installation.deleted", installationId, accountLogin, senderLogin };
  }

  return {
    kind: "installation.created",
    installationId,
    accountLogin,
    repositorySelection: readString(installation, "repository_selection") ?? "selected",
    repositories: readRepositories(payload),
    senderLogin,
  };
}

// ---------------------------------------------------------------------------
// Defensive readers: the payload is attacker-shaped until proven otherwise.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function parseJson(body: RawBody): Json {
  const text = typeof body === "string" ? body : body.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WebhookVerificationError("Rejected webhook delivery: body is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new WebhookVerificationError("Rejected webhook delivery: body is not a JSON object.");
  }
  return parsed as Json;
}

function readObject(source: Json, key: string): Json {
  const value = source[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function readString(source: Json, key: string): string | null {
  const value = source[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function readNumber(source: Json, key: string): number | null {
  const value = source[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

function readAction(payload: Json): string | null {
  return readString(payload, "action");
}

function readRepositories(payload: Json): readonly string[] {
  const value = payload.repositories;
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const name = readString(entry as Json, "full_name") ?? readString(entry as Json, "name");
    if (name !== null) names.push(name);
  }
  return names;
}
