/**
 * Unit tests for the sandbox layer's pure logic.
 *
 * Scope on purpose: NOTHING here needs a Docker daemon. The parts worth
 * testing in isolation are the ones where a bug is silent — frame
 * demultiplexing, label parsing, limit arithmetic, policy mapping, tar
 * encoding — and those are all pure functions precisely so they can be tested
 * this way. The Docker calls themselves get an integration test elsewhere,
 * against a real daemon, because mocking them would only assert that the mock
 * matches my beliefs about the API.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  DockerFrameDemuxer,
  LineAssembler,
  TIMEOUT_EXIT_CODE,
  buildExecCommand,
  demuxDockerStream,
  hostConfigForLimits,
  resolveNetworkPolicy,
  shellQuote,
  toEnvArray,
} from "../src/sandbox/docker.js";
import {
  SANDBOX_DOCKERFILE,
  SANDBOX_GID,
  SANDBOX_UID,
  tarArchive,
  untarEntries,
} from "../src/sandbox/image.js";
import {
  LABEL_MANAGED,
  LABEL_RUN_ID,
  managedLabels,
  parseSandboxLabels,
  shouldReap,
} from "../src/sandbox/reaper.js";
import {
  DEFAULT_NETWORK_POLICY,
  buildSandboxSpec,
  createSandboxProvider,
} from "../src/sandbox/index.js";
import type { SandboxLimits } from "../src/types.js";

const LIMITS: SandboxLimits = {
  cpus: 1.5,
  memoryMb: 2048,
  diskMb: 4096,
  maxLifetimeSec: 3600,
  idleTimeoutSec: 600,
};

/** Encode one Docker stream frame, the way the daemon does. */
function frame(stream: 0 | 1 | 2, payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = Buffer.alloc(8, 0);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

// ---------------------------------------------------------------------------

describe("DockerFrameDemuxer", () => {
  it("separates stdout and stderr", () => {
    const { stdout, stderr } = demuxDockerStream(
      Buffer.concat([frame(1, "out-a"), frame(2, "err-a"), frame(1, "out-b")]),
    );
    assert.equal(stdout, "out-aout-b");
    assert.equal(stderr, "err-a");
  });

  it("reassembles frames split at EVERY byte boundary", () => {
    // The real bug this guards: chunk boundaries fall wherever TCP puts them,
    // including inside the 8-byte header and inside a payload. If any split
    // point corrupts the output, this finds it.
    const data = Buffer.concat([
      frame(1, "hello "),
      frame(2, "warning!"),
      frame(1, "world\n"),
      frame(1, "x".repeat(300)),
    ]);

    for (let split = 1; split < data.length; split += 1) {
      const demuxer = new DockerFrameDemuxer();
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      for (const chunk of [data.subarray(0, split), data.subarray(split)]) {
        for (const f of demuxer.push(chunk)) {
          (f.stream === "stderr" ? err : out).push(f.payload);
        }
      }
      assert.equal(demuxer.pendingBytes, 0, `bytes left over when split at ${split}`);
      assert.equal(
        Buffer.concat(out).toString(),
        `hello world\n${"x".repeat(300)}`,
        `stdout corrupted when split at ${split}`,
      );
      assert.equal(Buffer.concat(err).toString(), "warning!", `stderr corrupted at ${split}`);
    }
  });

  it("emits nothing while a frame is incomplete, and reports the shortfall", () => {
    const full = frame(1, "payload");
    const demuxer = new DockerFrameDemuxer();

    assert.deepEqual(demuxer.push(full.subarray(0, 4)), []); // header only, partially
    assert.equal(demuxer.pendingBytes, 4);
    assert.deepEqual(demuxer.push(full.subarray(4, 10)), []); // header done, payload short
    assert.equal(demuxer.pendingBytes, 10);

    const frames = demuxer.push(full.subarray(10));
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.payload.toString(), "payload");
    assert.equal(demuxer.pendingBytes, 0);
  });

  it("decodes many frames delivered in one chunk", () => {
    const demuxer = new DockerFrameDemuxer();
    const chunk = Buffer.concat(
      Array.from({ length: 50 }, (_unused, i) => frame(i % 2 === 0 ? 1 : 2, `line-${i}`)),
    );
    assert.equal(demuxer.push(chunk).length, 50);
  });

  it("does not retain the accumulated buffer in emitted payloads", () => {
    // Payloads are copies, not views: a long-lived frame must not pin a
    // multi-megabyte scratch buffer.
    const demuxer = new DockerFrameDemuxer();
    const frames = demuxer.push(frame(1, "small"));
    assert.equal(frames[0]?.payload.length, 5);
  });
});

// ---------------------------------------------------------------------------

describe("LineAssembler", () => {
  it("holds back a partial line until its newline arrives", () => {
    const lines = new LineAssembler();
    assert.deepEqual(lines.push("hel"), []);
    assert.deepEqual(lines.push("lo\nwor"), ["hello"]);
    assert.deepEqual(lines.push("ld\n"), ["world"]);
    assert.equal(lines.flush(), null);
  });

  it("strips CR from CRLF output", () => {
    assert.deepEqual(new LineAssembler().push("a\r\nb\r\n"), ["a", "b"]);
  });

  it("flushes a trailing line that never got a newline", () => {
    const lines = new LineAssembler();
    assert.deepEqual(lines.push("no newline here"), []);
    assert.equal(lines.flush(), "no newline here");
    assert.equal(lines.flush(), null);
  });
});

// ---------------------------------------------------------------------------

describe("hostConfigForLimits", () => {
  it("maps fractional CPUs to NanoCpus and MB to bytes", () => {
    const host = hostConfigForLimits(LIMITS);
    assert.equal(host.NanoCpus, 1_500_000_000);
    assert.equal(host.Memory, 2048 * 1024 * 1024);
  });

  it("disables swap by pinning MemorySwap to Memory", () => {
    // Otherwise the memory limit becomes a swap cliff instead of a limit.
    const host = hostConfigForLimits(LIMITS);
    assert.equal(host.MemorySwap, host.Memory);
  });

  it("drops capabilities, forbids privilege escalation and runs docker-init", () => {
    const host = hostConfigForLimits(LIMITS);
    assert.deepEqual(host.CapDrop, ["ALL"]);
    assert.deepEqual(host.SecurityOpt, ["no-new-privileges:true"]);
    assert.equal(host.Init, true);
    assert.equal(host.OomKillDisable, false);
  });

  it("omits StorageOpt by default and emits it only when asked", () => {
    assert.equal(hostConfigForLimits(LIMITS).StorageOpt, undefined);
    assert.deepEqual(hostConfigForLimits(LIMITS, { diskQuota: true }).StorageOpt, {
      size: "4096m",
    });
  });

  it("applies a pids ceiling, overridable", () => {
    assert.equal(hostConfigForLimits(LIMITS).PidsLimit, 512);
    assert.equal(hostConfigForLimits(LIMITS, { pidsLimit: 64 }).PidsLimit, 64);
  });

  it("rejects limits Docker would reject, at the call site rather than the daemon", () => {
    assert.throws(() => hostConfigForLimits({ ...LIMITS, cpus: 0 }), RangeError);
    assert.throws(() => hostConfigForLimits({ ...LIMITS, cpus: -1 }), RangeError);
    assert.throws(() => hostConfigForLimits({ ...LIMITS, memoryMb: 4 }), RangeError);
    assert.throws(() => hostConfigForLimits({ ...LIMITS, maxLifetimeSec: 0 }), RangeError);
    assert.throws(() => hostConfigForLimits({ ...LIMITS, idleTimeoutSec: 0 }), RangeError);
  });
});

// ---------------------------------------------------------------------------

describe("resolveNetworkPolicy", () => {
  it("maps 'none' to NetworkMode none, fully enforced", () => {
    const resolved = resolveNetworkPolicy({ mode: "none" });
    assert.equal(resolved.networkMode, "none");
    assert.equal(resolved.enforced, true);
    assert.deepEqual(resolved.env, {});
  });

  it("maps 'open' to the default bridge", () => {
    assert.equal(resolveNetworkPolicy({ mode: "open" }).networkMode, "bridge");
    assert.equal(
      resolveNetworkPolicy({ mode: "open" }, { openNetworkName: "cloud-agent-dev" }).networkMode,
      "cloud-agent-dev",
    );
  });

  it("FAILS CLOSED on an allowlist with no egress proxy configured", () => {
    // The behaviour this layer must never have is silently treating an
    // allowlist as open egress.
    assert.throws(
      () => resolveNetworkPolicy({ mode: "allowlist", hosts: ["github.com"] }),
      /requires an egress proxy/,
    );
  });

  it("degrades to open egress only on an explicit opt-in, and says it is not enforced", () => {
    const resolved = resolveNetworkPolicy(
      { mode: "allowlist", hosts: ["github.com", "registry.npmjs.org"] },
      { allowUnenforcedAllowlist: true },
    );
    assert.equal(resolved.enforced, false);
    assert.match(resolved.note, /NOT ENFORCED/);
    assert.equal(resolved.env["CLOUD_AGENT_ALLOWED_HOSTS"], "github.com,registry.npmjs.org");
  });

  it("is enforced only when the egress network is --internal", () => {
    const egress = {
      networkName: "cloud-agent-egress",
      proxyUrl: "http://egress-proxy:3128",
      networkIsInternal: true,
    };
    const policy = { mode: "allowlist", hosts: ["github.com"] } as const;

    const enforced = resolveNetworkPolicy(policy, { egress });
    assert.equal(enforced.networkMode, "cloud-agent-egress");
    assert.equal(enforced.enforced, true);
    assert.equal(enforced.env["HTTPS_PROXY"], "http://egress-proxy:3128");
    assert.equal(enforced.env["NO_PROXY"], "localhost,127.0.0.1,::1");

    const advisory = resolveNetworkPolicy(policy, {
      egress: { ...egress, networkIsInternal: false },
    });
    assert.equal(advisory.enforced, false);
    assert.match(advisory.note, /NOT ENFORCED/);
  });

  it("sets both upper- and lower-case proxy variables", () => {
    // Node honours one spelling, curl and git honour the other. Setting one is
    // a bug that only shows up for whichever tool you did not test with.
    const env = resolveNetworkPolicy(
      { mode: "allowlist", hosts: [] },
      {
        egress: {
          networkName: "n",
          proxyUrl: "http://p:3128",
          networkIsInternal: true,
        },
      },
    ).env;
    for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"]) {
      assert.equal(env[key], "http://p:3128", `missing ${key}`);
    }
  });
});

// ---------------------------------------------------------------------------

describe("labels and reaping", () => {
  it("stamps both labels the reaper depends on", () => {
    const labels = managedLabels("run-123");
    assert.equal(labels[LABEL_MANAGED], "true");
    assert.equal(labels[LABEL_RUN_ID], "run-123");
  });

  it("refuses an empty run id at create time", () => {
    assert.throws(() => managedLabels(""), /runId must not be empty/);
  });

  it("round-trips through parseSandboxLabels", () => {
    const createdAt = new Date("2026-12-06T10:00:00.000Z");
    const parsed = parseSandboxLabels(managedLabels("run-123", createdAt));
    assert.equal(parsed.managed, true);
    assert.equal(parsed.runId, "run-123");
    assert.equal(parsed.createdAt?.toISOString(), createdAt.toISOString());
  });

  it("treats missing, foreign and malformed labels as not ours", () => {
    for (const labels of [undefined, null, {}, { app: "someone-elses" }]) {
      const parsed = parseSandboxLabels(labels);
      assert.equal(parsed.managed, false);
      assert.equal(parsed.runId, null);
    }
    const partial = parseSandboxLabels({
      [LABEL_MANAGED]: "true",
      [LABEL_RUN_ID]: "",
      "cloud-agent.created-at": "not-a-date",
    });
    assert.equal(partial.managed, true);
    assert.equal(partial.runId, null, "an empty run id must not read as a run id");
    assert.equal(partial.createdAt, null);
  });

  const reapInput = (labels: Record<string, string>, overrides: Partial<Parameters<typeof shouldReap>[0]> = {}) => ({
    labels: parseSandboxLabels(labels),
    id: "container-1",
    activeRunIds: new Set<string>(),
    protectedIds: new Set<string>(),
    ...overrides,
  });

  it("never reaps a container it did not label", () => {
    assert.equal(shouldReap(reapInput({ app: "postgres" })), false);
  });

  it("never reaps a sandbox the current process is holding", () => {
    assert.equal(
      shouldReap(reapInput(managedLabels("run-1"), { protectedIds: new Set(["container-1"]) })),
      false,
    );
  });

  it("keeps a managed container whose run is still active", () => {
    assert.equal(
      shouldReap(reapInput(managedLabels("run-1"), { activeRunIds: new Set(["run-1"]) })),
      false,
    );
  });

  it("reaps a managed container whose run is gone", () => {
    assert.equal(
      shouldReap(reapInput(managedLabels("run-1"), { activeRunIds: new Set(["run-2"]) })),
      true,
    );
  });

  it("reaps a managed container with no run id at all", () => {
    // Ours and unaccounted for. That is the definition of an orphan.
    assert.equal(shouldReap(reapInput({ [LABEL_MANAGED]: "true" })), true);
  });
});

// ---------------------------------------------------------------------------

describe("exec command construction", () => {
  it("quotes so the shell sees one literal argument", () => {
    assert.equal(shellQuote("plain"), "'plain'");
    assert.equal(shellQuote("it's"), `'it'\\''s'`);
    assert.equal(shellQuote("rm -rf $HOME; echo `id`"), "'rm -rf $HOME; echo `id`'");
  });

  it("runs the command unwrapped when no deadline is set", () => {
    assert.deepEqual(buildExecCommand("npm test"), ["/bin/bash", "-c", "npm test"]);
    assert.deepEqual(buildExecCommand("npm test", 0), ["/bin/bash", "-c", "npm test"]);
  });

  it("wraps in coreutils timeout so the process is actually killed", () => {
    // A host-side timer only stops reading; it cannot stop a `while true`.
    const argv = buildExecCommand("sleep 999", 30);
    assert.equal(argv[2], `exec timeout -k 5s 30s /bin/bash -c 'sleep 999'`);
  });

  it("rounds a fractional deadline up, never to zero", () => {
    assert.match(String(buildExecCommand("x", 0.5)[2]), /timeout -k 5s 1s/);
  });

  it("survives a command containing quotes", () => {
    const argv = buildExecCommand(`echo "it's fine"`, 10);
    assert.equal(argv[2], `exec timeout -k 5s 10s /bin/bash -c 'echo "it'\\''s fine"'`);
  });

  it("uses timeout's documented exit code", () => {
    assert.equal(TIMEOUT_EXIT_CODE, 124);
  });
});

describe("toEnvArray", () => {
  it("produces Docker's KEY=VALUE form", () => {
    assert.deepEqual(toEnvArray({ A: "1", B: "x=y" }), ["A=1", "B=x=y"]);
    assert.deepEqual(toEnvArray({}), []);
  });
});

// ---------------------------------------------------------------------------

describe("tar", () => {
  it("round-trips a file", () => {
    const entries = untarEntries(
      tarArchive([{ name: "a/b.txt", contents: Buffer.from("hello"), uid: 10001, gid: 10001 }]),
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.name, "a/b.txt");
    assert.equal(entries[0]?.contents.toString(), "hello");
    assert.equal(entries[0]?.uid, 10001);
  });

  it("round-trips contents that are not block-aligned, and empty files", () => {
    for (const size of [0, 1, 511, 512, 513, 2048, 5000]) {
      const contents = Buffer.alloc(size, 0x41);
      const [entry] = untarEntries(tarArchive([{ name: "f", contents }]));
      assert.equal(entry?.contents.length, size, `size ${size} did not round-trip`);
      assert.ok(entry?.contents.equals(contents));
    }
  });

  it("pads every archive to whole 512-byte blocks and ends with two zero blocks", () => {
    const archive = tarArchive([{ name: "f", contents: Buffer.from("abc") }]);
    assert.equal(archive.length % 512, 0);
    assert.ok(archive.subarray(archive.length - 1024).every((byte) => byte === 0));
  });

  it("writes a checksum a conforming reader accepts", () => {
    // Recompute the ustar checksum the way tar(1) does: the checksum field
    // itself counted as eight spaces.
    const header = tarArchive([{ name: "f", contents: Buffer.from("x") }]).subarray(0, 512);
    const stored = Number.parseInt(header.subarray(148, 154).toString("ascii"), 8);
    const scratch = Buffer.from(header);
    scratch.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of scratch) sum += byte;
    assert.equal(stored, sum);
  });

  it("marks entries as ustar regular files", () => {
    const header = tarArchive([{ name: "f", contents: Buffer.from("x") }]).subarray(0, 512);
    assert.equal(header.subarray(257, 262).toString("ascii"), "ustar");
    assert.equal(String.fromCharCode(header[156] ?? 0), "0");
  });

  it("strips a leading slash so the entry is relative to the extraction root", () => {
    const [entry] = untarEntries(
      tarArchive([{ name: "/workspace/x.txt", contents: Buffer.from("") }]),
    );
    assert.equal(entry?.name, "workspace/x.txt");
  });

  it("refuses a path too long for a ustar header instead of truncating it", () => {
    assert.throws(
      () => tarArchive([{ name: `${"d/".repeat(60)}f`, contents: Buffer.from("") }]),
      /too long/,
    );
  });

  it("handles multiple entries", () => {
    const entries = untarEntries(
      tarArchive([
        { name: "one", contents: Buffer.from("1") },
        { name: "two", contents: Buffer.from("22") },
        { name: "three", contents: Buffer.from("333") },
      ]),
    );
    assert.deepEqual(
      entries.map((e) => [e.name, e.contents.toString()]),
      [
        ["one", "1"],
        ["two", "22"],
        ["three", "333"],
      ],
    );
  });

  it("returns nothing for an empty archive", () => {
    assert.deepEqual(untarEntries(tarArchive([])), []);
    assert.deepEqual(untarEntries(Buffer.alloc(0)), []);
  });
});

// ---------------------------------------------------------------------------

describe("the sandbox image definition", () => {
  const onDisk = readFileSync(
    fileURLToPath(new URL("../docker/sandbox.Dockerfile", import.meta.url)),
    "utf8",
  );

  /** Comments and blank lines differ between the two copies; instructions must not. */
  const instructions = (text: string): string[] =>
    text
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0 && !line.startsWith("#"));

  it("matches docker/sandbox.Dockerfile instruction for instruction", () => {
    // image.ts embeds the Dockerfile so a deployed dist/ can build it without
    // the repo. This test is what stops the two copies drifting.
    assert.deepEqual(instructions(SANDBOX_DOCKERFILE), instructions(onDisk));
  });

  it("runs as a non-root user", () => {
    assert.match(SANDBOX_DOCKERFILE, /^USER \$\{SANDBOX_USER\}$/mu);
    assert.ok(SANDBOX_UID > 0 && SANDBOX_GID > 0);
    assert.match(SANDBOX_DOCKERFILE, new RegExp(`ARG SANDBOX_UID=${SANDBOX_UID}`, "u"));
  });

  it("ships the tools a run cannot work without", () => {
    for (const tool of ["git", "ripgrep", "ca-certificates", "coreutils"]) {
      assert.match(SANDBOX_DOCKERFILE, new RegExp(`\\b${tool}\\b`, "u"), `missing ${tool}`);
    }
  });

  it("pre-creates the workdir owned by the sandbox user", () => {
    // Docker seeds a fresh named volume from the image directory, including
    // its owner. Without this the mounted workdir is root-owned and the
    // non-root agent cannot write to it.
    assert.match(SANDBOX_DOCKERFILE, /mkdir -p \/workspace/u);
    assert.match(SANDBOX_DOCKERFILE, /chown "\$\{SANDBOX_UID\}:\$\{SANDBOX_GID\}" \/workspace/u);
  });

  it("keeps PID 1 alive so the container is a long-lived exec target", () => {
    assert.match(SANDBOX_DOCKERFILE, /CMD \["sleep", "infinity"\]/u);
  });
});

// ---------------------------------------------------------------------------

describe("the provider seam", () => {
  it("returns a docker provider named 'docker'", () => {
    // Constructing it talks to no daemon; only create() does.
    assert.equal(createSandboxProvider("docker").name, "docker");
  });

  it("returns an e2b stub that refuses loudly rather than silently", async () => {
    const provider = createSandboxProvider("e2b");
    assert.equal(provider.name, "e2b");
    await assert.rejects(
      provider.create(buildSandboxSpec({ runId: "run-1" })),
      /not implemented/,
    );
    // Especially this one: a stub returning 0 would log "0 orphans reclaimed"
    // and be believed.
    await assert.rejects(provider.reapOrphans(), /not implemented/);
  });

  it("rejects an unknown provider name from config", () => {
    assert.throws(
      () => createSandboxProvider("podman" as "docker"),
      /unknown sandbox provider: podman/,
    );
  });
});

describe("buildSandboxSpec", () => {
  it("defaults to no network", () => {
    // Open egress is opt-in. The agent phase needs no internet; the repo is
    // already on disk and the model is reached from the control plane.
    assert.deepEqual(DEFAULT_NETWORK_POLICY, { mode: "none" });
    assert.deepEqual(buildSandboxSpec({ runId: "run-1" }).network, { mode: "none" });
  });

  it("fills in limits, image and workdir, and lets callers override piecemeal", () => {
    const spec = buildSandboxSpec({ runId: "run-1", limits: { cpus: 4 } });
    assert.equal(spec.limits.cpus, 4);
    assert.equal(spec.limits.memoryMb, 4096, "unspecified limits keep their defaults");
    assert.equal(spec.workdir, "/workspace");
    assert.ok(spec.image.length > 0);
    assert.deepEqual(spec.env, {});
  });

  it("produces limits the Docker mapper accepts", () => {
    assert.doesNotThrow(() => hostConfigForLimits(buildSandboxSpec({ runId: "r" }).limits));
  });
});
