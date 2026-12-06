/**
 * The sandbox image, and the tar plumbing both the image build and the
 * container archive API need.
 *
 * Two things live here because they share one primitive:
 *
 *   1. `SANDBOX_DOCKERFILE` + `ensureSandboxImage()` — the image the control
 *      plane runs agent containers from, and the build-on-first-use helper.
 *   2. A minimal ustar reader/writer — Docker's build endpoint wants a tar of
 *      the build context, and the container archive endpoints (`PUT/GET
 *      /containers/{id}/archive`) speak tar as well. Writing ~120 lines of tar
 *      is cheaper than taking `tar-fs` as a direct dependency, and it is pure,
 *      synchronous and unit-testable, which the Docker calls are not.
 *
 * Nothing in this file imports from docker.ts; the dependency runs one way
 * (docker.ts -> image.ts) so there is no ESM cycle.
 */

import { Readable } from "node:stream";

import type Dockerode from "dockerode";

import { CONFIG_DEFAULTS } from "../config.js";

// ---------------------------------------------------------------------------
// Image identity
// ---------------------------------------------------------------------------

/**
 * The image every default in this project names. Re-exported from
 * `CONFIG_DEFAULTS.SANDBOX_IMAGE` rather than restated: config.ts is the
 * single source of truth, and three independent literals for one image is how
 * `docker build` and `docker run` ended up disagreeing.
 *
 * `ensureSandboxImage` only builds when the tag is absent, so a `:latest` tag
 * on a host that already has an image will keep the stale one. Rebuild
 * explicitly (`make sandbox-image`, or `rebuild: true`) after changing
 * SANDBOX_DOCKERFILE.
 */
export const DEFAULT_SANDBOX_IMAGE: string = CONFIG_DEFAULTS.SANDBOX_IMAGE;

/** Must match the ARGs in docker/sandbox.Dockerfile. */
export const SANDBOX_UID = 10001;
export const SANDBOX_GID = 10001;
export const SANDBOX_USER = "agent";

/** Where the Dockerfile pre-creates a writable directory for the work volume. */
export const SANDBOX_DEFAULT_WORKDIR = "/workspace";

/**
 * MULTI-RUN ISOLATION MODEL
 *
 * One container and one named volume per run, never a shared workspace. Inside
 * that workspace, the intended layout for a run that touches one repository
 * more than once is a dedicated `git worktree` per task rather than repeated
 * clones or `git checkout` against a shared tree — this is what OpenAI's Codex
 * cloud does, and the reason is collision rather than disk: two agents sharing
 * a checkout fight over `HEAD`, over the index, and over `.git/index.lock`,
 * and the failure is intermittent and awful to debug. A worktree gives each
 * task its own `HEAD`, its own index and its own working files while sharing
 * one object store, so it is both the cheap option and the safe one.
 *
 * Container-level isolation (this file) and worktree-level isolation (the run
 * lifecycle, which owns the clone) are complementary: the container stops one
 * run from reaching another run's files, the worktree stops one run from
 * corrupting another's git state within a shared cache.
 */

/**
 * The image definition, embedded as text.
 *
 * It is embedded rather than read from disk because the control plane is
 * deployed as a compiled `dist/` bundle that does not ship the repository, and
 * "build the sandbox image if it is missing" has to work there. docker/
 * sandbox.Dockerfile is the human-facing copy; test/sandbox.test.ts asserts
 * the two agree so the duplication cannot drift silently.
 */
export const SANDBOX_DOCKERFILE = `FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \\
 && apt-get install -y --no-install-recommends \\
      ca-certificates \\
      coreutils \\
      curl \\
      git \\
      less \\
      openssh-client \\
      procps \\
      ripgrep \\
 && rm -rf /var/lib/apt/lists/*

ARG SANDBOX_UID=${SANDBOX_UID}
ARG SANDBOX_GID=${SANDBOX_GID}
ARG SANDBOX_USER=${SANDBOX_USER}

RUN groupadd --gid "\${SANDBOX_GID}" "\${SANDBOX_USER}" \\
 && useradd --uid "\${SANDBOX_UID}" --gid "\${SANDBOX_GID}" \\
            --create-home --shell /bin/bash "\${SANDBOX_USER}"

RUN mkdir -p ${SANDBOX_DEFAULT_WORKDIR} \\
 && chown "\${SANDBOX_UID}:\${SANDBOX_GID}" ${SANDBOX_DEFAULT_WORKDIR}

ENV HOME=/home/${SANDBOX_USER} \\
    npm_config_cache=/home/${SANDBOX_USER}/.npm \\
    GIT_TERMINAL_PROMPT=0

USER \${SANDBOX_USER}
WORKDIR ${SANDBOX_DEFAULT_WORKDIR}

CMD ["sleep", "infinity"]
`;

// ---------------------------------------------------------------------------
// Image build
// ---------------------------------------------------------------------------

export interface EnsureImageOptions {
  /** Defaults to DEFAULT_SANDBOX_IMAGE. */
  readonly tag?: string;
  /** Build even when the tag already resolves. */
  readonly rebuild?: boolean;
  /** Receives one build-log line at a time. */
  readonly onProgress?: (line: string) => void;
}

/**
 * In-process guard against two concurrent `create()` calls both deciding the
 * image is missing and racing two builds of the same tag. Keyed by tag; the
 * entry is dropped on failure so a later call can retry.
 */
const inFlightBuilds = new Map<string, Promise<string>>();

/**
 * Resolve the sandbox image, building it from SANDBOX_DOCKERFILE if absent.
 * Returns the tag, so callers can use the result directly as `Image`.
 */
export function ensureSandboxImage(
  docker: Dockerode,
  options: EnsureImageOptions = {},
): Promise<string> {
  const tag = options.tag ?? DEFAULT_SANDBOX_IMAGE;
  const existing = inFlightBuilds.get(tag);
  if (existing && !options.rebuild) return existing;

  const build = ensureSandboxImageUncached(docker, tag, options).finally(() => {
    // Drop the memo either way: on success the next call takes the cheap
    // `inspect` path, on failure the next call gets a real retry.
    inFlightBuilds.delete(tag);
  });
  inFlightBuilds.set(tag, build);
  return build;
}

async function ensureSandboxImageUncached(
  docker: Dockerode,
  tag: string,
  options: EnsureImageOptions,
): Promise<string> {
  if (!options.rebuild) {
    try {
      await docker.getImage(tag).inspect();
      return tag;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      // Fall through and build.
    }
  }

  const context = tarArchive([
    { name: "Dockerfile", contents: Buffer.from(SANDBOX_DOCKERFILE, "utf8") },
  ]);

  // @types/dockerode types the build context as string | ReadableStream |
  // ImageBuildContext, with a callback overload first; handing it a Buffer
  // picks the callback overload and the result types as `void & Promise<...>`.
  // Readable.from(buffer) satisfies the promise overload directly. The array
  // wrapper matters: Readable.from(buffer) alone iterates the Buffer byte by
  // byte and produces a stream of numbers.
  const stream: NodeJS.ReadableStream = await docker.buildImage(Readable.from([context]), {
    t: tag,
    dockerfile: "Dockerfile",
    rm: true,
    forcerm: true,
  });

  await followBuild(docker, stream, options.onProgress);
  return tag;
}

/**
 * The build endpoint streams newline-delimited JSON and reports failures *in
 * the body* with HTTP 200, so "the request succeeded" says nothing about
 * whether the image exists. docker-modem's followProgress surfaces those
 * in-band errors; without it a failed build silently looks like a success and
 * the next `create()` fails with a confusing "no such image".
 */
function followBuild(
  docker: Dockerode,
  stream: NodeJS.ReadableStream,
  onProgress?: (line: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    docker.modem.followProgress(
      stream,
      (error: Error | null) => (error ? reject(error) : resolve()),
      (event: unknown) => {
        if (!onProgress) return;
        const line = buildLogLine(event);
        if (line) onProgress(line);
      },
    );
  });
}

function buildLogLine(event: unknown): string | null {
  if (typeof event !== "object" || event === null) return null;
  const record = event as Record<string, unknown>;
  const stream = record["stream"];
  if (typeof stream === "string") {
    const trimmed = stream.replace(/\s+$/u, "");
    return trimmed.length > 0 ? trimmed : null;
  }
  const status = record["status"];
  return typeof status === "string" ? status : null;
}

/** Docker's 404s arrive as errors carrying a numeric `statusCode`. */
export function isNotFound(error: unknown): boolean {
  return statusCodeOf(error) === 404;
}

export function statusCodeOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { statusCode?: unknown }).statusCode;
  return typeof code === "number" ? code : null;
}

// ---------------------------------------------------------------------------
// Minimal ustar reader / writer
// ---------------------------------------------------------------------------

export interface TarEntry {
  /** Relative path inside the archive. No leading slash. */
  readonly name: string;
  readonly contents: Buffer;
  /** Octal file mode. Defaults to 0o644. */
  readonly mode?: number;
  readonly uid?: number;
  readonly gid?: number;
  /** Seconds since the epoch. Defaults to 0 for reproducible archives. */
  readonly mtime?: number;
}

const BLOCK_SIZE = 512;

/** Byte offsets of the ustar header fields. Spelled out so the maths below reads. */
const FIELD = {
  name: [0, 100],
  mode: [100, 8],
  uid: [108, 8],
  gid: [116, 8],
  size: [124, 12],
  mtime: [136, 12],
  chksum: [148, 8],
  typeflag: [156, 1],
  magic: [257, 6],
  version: [263, 2],
  uname: [265, 32],
  gname: [297, 32],
  prefix: [345, 155],
} as const;

/**
 * Build a tar archive in memory.
 *
 * Deliberately supports only regular files: that is all either caller needs,
 * and refusing to half-implement directories and symlinks keeps the reader
 * below honest about what it can be handed back.
 */
export function tarArchive(entries: readonly TarEntry[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const name = normalizeTarName(entry.name);
    if (Buffer.byteLength(name, "utf8") > 100) {
      // ustar can split long names across name+prefix. Rather than implement
      // the split and get it subtly wrong, refuse loudly.
      throw new Error(
        `tarArchive: path too long for a ustar header (max 100 bytes): ${name}`,
      );
    }

    const header = Buffer.alloc(BLOCK_SIZE, 0);
    writeString(header, name, FIELD.name);
    writeOctal(header, entry.mode ?? 0o644, FIELD.mode);
    writeOctal(header, entry.uid ?? 0, FIELD.uid);
    writeOctal(header, entry.gid ?? 0, FIELD.gid);
    writeOctal(header, entry.contents.length, FIELD.size);
    writeOctal(header, entry.mtime ?? 0, FIELD.mtime);
    header[FIELD.typeflag[0]] = 0x30; // '0' = regular file
    writeString(header, "ustar", FIELD.magic);
    writeString(header, "00", FIELD.version, /* nulTerminate */ false);

    // The checksum is computed with the checksum field itself read as eight
    // spaces. Fill first, sum, then overwrite — getting this order wrong
    // produces an archive Docker rejects with a useless "invalid tar header".
    header.fill(0x20, FIELD.chksum[0], FIELD.chksum[0] + FIELD.chksum[1]);
    let sum = 0;
    for (const byte of header) sum += byte;
    // Six octal digits, NUL, then space: the format every tar implementation
    // agrees on, unlike the "seven digits" variant some producers emit.
    header.write(sum.toString(8).padStart(6, "0"), FIELD.chksum[0], "ascii");
    header[FIELD.chksum[0] + 6] = 0x00;
    header[FIELD.chksum[0] + 7] = 0x20;

    blocks.push(header, entry.contents, Buffer.alloc(padding(entry.contents.length), 0));
  }

  // Two zero blocks mark end-of-archive.
  blocks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return Buffer.concat(blocks);
}

/**
 * Read the regular files out of a tar archive.
 *
 * Non-regular entries (directories, and GNU/pax extension records) are skipped
 * rather than surfaced; their payloads are still stepped over correctly so the
 * files that follow them parse.
 */
export function untarEntries(archive: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;

  while (offset + BLOCK_SIZE <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK_SIZE);
    if (isZeroBlock(header)) break;

    const size = readOctal(header, FIELD.size);
    const typeflag = header[FIELD.typeflag[0]] ?? 0;
    const body = offset + BLOCK_SIZE;
    const isRegularFile = typeflag === 0x30 /* '0' */ || typeflag === 0x00 /* legacy */;

    if (isRegularFile) {
      const prefix = readString(header, FIELD.prefix);
      const name = readString(header, FIELD.name);
      entries.push({
        name: prefix ? `${prefix}/${name}` : name,
        contents: archive.subarray(body, body + size),
        mode: readOctal(header, FIELD.mode),
        uid: readOctal(header, FIELD.uid),
        gid: readOctal(header, FIELD.gid),
        mtime: readOctal(header, FIELD.mtime),
      });
    }

    offset = body + size + padding(size);
  }

  return entries;
}

/** Docker's archive API wants paths relative to the extraction root. */
export function normalizeTarName(name: string): string {
  return name.replace(/^\/+/u, "");
}

function padding(size: number): number {
  const remainder = size % BLOCK_SIZE;
  return remainder === 0 ? 0 : BLOCK_SIZE - remainder;
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

function writeString(
  header: Buffer,
  value: string,
  field: readonly [number, number],
  nulTerminate = true,
): void {
  const [offset, length] = field;
  const limit = nulTerminate ? length - 1 : length;
  header.write(value.slice(0, limit), offset, limit, "utf8");
}

function writeOctal(
  header: Buffer,
  value: number,
  field: readonly [number, number],
): void {
  const [offset, length] = field;
  // length - 1 digits plus a trailing NUL.
  header.write(Math.floor(value).toString(8).padStart(length - 1, "0"), offset, "ascii");
}

function readString(header: Buffer, field: readonly [number, number]): string {
  const [offset, length] = field;
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
}

function readOctal(header: Buffer, field: readonly [number, number]): number {
  const text = readString(header, field).trim();
  if (text.length === 0) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}
