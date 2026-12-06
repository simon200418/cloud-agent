/**
 * Live sandbox tests: the half of the Docker layer that unit tests cannot
 * reach.
 *
 * WHY THIS FILE EXISTS. test/sandbox.test.ts covers every pure function in the
 * sandbox layer and passes whether or not the layer works, because the facts
 * that break it live in the daemon: whether a hardened container can chown a
 * freshly mounted volume (it cannot), whether Docker seeds a volume's
 * ownership from the image (it does), whether a container attached to `none`
 * can be connected to a second network (it cannot). Each of those cost a
 * production-shaped failure that 56 green unit tests said nothing about.
 *
 * WHY IT SKIPS INSTEAD OF FAILING. CI without a Docker socket must stay green,
 * so every test here calls `t.skip()` when the daemon is unreachable rather
 * than asserting. A skipped run is honest; a passing run without a daemon
 * would be the exact lie this file was written to stop.
 *
 * Every resource is labelled with a per-process run-id prefix and removed in
 * `after()`, including after a mid-test throw.
 */

import assert from "node:assert/strict";
import { after, describe, it, type TestContext } from "node:test";

import Dockerode from "dockerode";

import {
  buildSandboxSpec,
  DockerSandboxProvider,
  LABEL_MANAGED,
  LABEL_RUN_ID,
  managedLabels,
  reapOrphanResources,
  SANDBOX_UID,
  type DockerSandboxProviderOptions,
  type MutableNetworkSandbox,
} from "../src/sandbox/index.js";
import type { Sandbox } from "../src/types.js";

// ---------------------------------------------------------------------------
// Daemon probe
// ---------------------------------------------------------------------------

const docker = new Dockerode();

/**
 * One probe for the whole file. `ping()` is the cheapest call that proves the
 * socket is there and the daemon answers; a missing socket rejects instantly
 * rather than hanging, so no timeout race is needed.
 */
const dockerAvailable: boolean = await docker
  .ping()
  .then(() => true)
  .catch(() => false);

const SKIP_REASON = "no Docker daemon reachable; live sandbox checks skipped";

/** Prefix every run id so cleanup can find our resources and only ours. */
const PREFIX = `live-${process.pid.toString(36)}-`;
let counter = 0;
const nextRunId = (): string => `${PREFIX}${(counter += 1).toString(36)}`;

const open: Sandbox[] = [];

async function createSandbox(
  provider: DockerSandboxProvider,
  overrides: { readonly workdir?: string; readonly runId?: string } = {},
): Promise<Sandbox> {
  const sandbox = await provider.create(
    buildSandboxSpec({
      runId: overrides.runId ?? nextRunId(),
      ...(overrides.workdir === undefined ? {} : { workdir: overrides.workdir }),
      // Short deadlines: a leaked live sandbox should die on its own rather
      // than sit on the host for an hour if cleanup itself fails.
      limits: { maxLifetimeSec: 600, idleTimeoutSec: 600 },
    }),
  );
  open.push(sandbox);
  return sandbox;
}

function newProvider(options: DockerSandboxProviderOptions = {}): DockerSandboxProvider {
  return new DockerSandboxProvider({ logger: () => {}, ...options });
}

after(async () => {
  if (!dockerAvailable) return;
  for (const sandbox of open) await sandbox.dispose().catch(() => undefined);

  // Belt and braces: sweep anything carrying this process's prefix, including
  // helper containers a mid-create failure could have stranded.
  const filters = { label: [`${LABEL_MANAGED}=true`] };
  const containers = await docker.listContainers({ all: true, filters }).catch(() => []);
  for (const info of containers) {
    if (!(info.Labels?.[LABEL_RUN_ID] ?? "").startsWith(PREFIX)) continue;
    await docker.getContainer(info.Id).remove({ force: true, v: true }).catch(() => undefined);
  }
  const { Volumes } = await docker.listVolumes({ filters }).catch(() => ({ Volumes: [] }));
  for (const info of Volumes ?? []) {
    if (!(info.Labels?.[LABEL_RUN_ID] ?? "").startsWith(PREFIX)) continue;
    await docker.getVolume(info.Name).remove({ force: true }).catch(() => undefined);
  }
});

/** Returns true when the test should proceed. */
function ready(t: TestContext): boolean {
  if (dockerAvailable) return true;
  t.skip(SKIP_REASON);
  return false;
}

// ---------------------------------------------------------------------------

describe("live sandbox: workdir ownership", () => {
  it("mounts the work volume owned by the unprivileged sandbox user", async (t) => {
    if (!ready(t)) return;
    const sandbox = await createSandbox(newProvider());

    // The regression this file was created for: create() used to chown the
    // mounted volume from inside the container, which CapDrop:ALL makes
    // impossible, so every single create() threw.
    const who = await sandbox.exec("id -u && stat -c '%u' /workspace && touch /workspace/.w");
    assert.equal(who.exitCode, 0, who.stderr);
    assert.deepEqual(who.stdout.trim().split("\n"), [String(SANDBOX_UID), String(SANDBOX_UID)]);
  });

  it("keeps the hardening that makes the chown impossible", async (t) => {
    if (!ready(t)) return;
    const sandbox = await createSandbox(newProvider());
    const info = await docker.getContainer(sandbox.id).inspect();
    assert.deepEqual(info.HostConfig.CapDrop, ["ALL"]);
    assert.ok(info.HostConfig.SecurityOpt?.includes("no-new-privileges:true"));
    assert.equal(info.Config.User, `${SANDBOX_UID}:${SANDBOX_UID}`);
  });

  it("prepares a workdir the image does not pre-create", async (t) => {
    if (!ready(t)) return;
    // Volume seeding only carries ownership for a directory that exists in the
    // image. This path exercises the privileged helper container instead.
    const sandbox = await createSandbox(newProvider(), { workdir: "/srv/agent-work" });
    const probe = await sandbox.exec("stat -c '%u' /srv/agent-work && touch /srv/agent-work/f");
    assert.equal(probe.exitCode, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), String(SANDBOX_UID));

    // The helper must not outlive create().
    const left = await docker.listContainers({
      all: true,
      filters: { label: [`${LABEL_RUN_ID}=${sandbox.runId}`] },
    });
    assert.deepEqual(left.map((c) => c.Id), [sandbox.id]);
  });
});

describe("live sandbox: file round-trip", () => {
  it("writes files the non-root agent can read and edit", async (t) => {
    if (!ready(t)) return;
    const sandbox = await createSandbox(newProvider());

    await sandbox.writeFile("/workspace/probe.txt", "written-by-test\n");
    assert.equal(await sandbox.readFile("/workspace/probe.txt"), "written-by-test\n");

    const owner = await sandbox.exec("stat -c '%u' /workspace/probe.txt");
    assert.equal(owner.stdout.trim(), String(SANDBOX_UID));

    // The point of setting uid/gid in the tar header: the agent, which is not
    // root, has to be able to change what the control plane wrote.
    const edit = await sandbox.exec("echo appended >> /workspace/probe.txt");
    assert.equal(edit.exitCode, 0, edit.stderr);
    assert.equal(await sandbox.readFile("/workspace/probe.txt"), "written-by-test\nappended\n");
  });

  it("survives nesting, overwriting, UTF-8 and sizes past one stream chunk", async (t) => {
    if (!ready(t)) return;
    const sandbox = await createSandbox(newProvider());

    await sandbox.exec("mkdir -p /workspace/a/b");
    await sandbox.writeFile("/workspace/a/b/f.txt", "first\n");
    await sandbox.writeFile("/workspace/a/b/f.txt", "second\n");
    assert.equal(await sandbox.readFile("/workspace/a/b/f.txt"), "second\n");

    // Multi-byte characters: the tar size field is bytes, not characters.
    await sandbox.writeFile("/workspace/u.txt", "héllo→✓\n");
    assert.equal(await sandbox.readFile("/workspace/u.txt"), "héllo→✓\n");

    const big = "x".repeat(300_000);
    await sandbox.writeFile("/workspace/big.txt", big);
    assert.equal(await sandbox.readFile("/workspace/big.txt"), big);
  });

  it("reports a missing file instead of returning empty content", async (t) => {
    if (!ready(t)) return;
    const sandbox = await createSandbox(newProvider());
    await assert.rejects(sandbox.readFile("/workspace/nope.txt"), /no such file/u);
  });
});

describe("live sandbox: exec", () => {
  it("separates stdout from stderr and reports the real exit code", async (t) => {
    if (!ready(t)) return;
    const sandbox = await createSandbox(newProvider());
    const result = await sandbox.exec("echo out; echo err 1>&2; exit 3");
    assert.equal(result.stdout, "out\n");
    assert.equal(result.stderr, "err\n");
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, false);
  });

  it("enforces the per-command deadline and says so", async (t) => {
    if (!ready(t)) return;
    const sandbox = await createSandbox(newProvider());

    const timedOut = await sandbox.exec("sleep 300.5", { timeoutSec: 2 });
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.exitCode, 124);

    // The deadline must kill the process, not merely stop reading its output:
    // a `while true` that outlives its "timeout" burns the run's CPU quota for
    // the rest of the sandbox's life. Asserted against the full process table
    // rather than pgrep, because PID 1 of every sandbox is `sleep infinity`
    // and because a pgrep pattern matches the shell running the pgrep.
    const survivors = await sandbox.exec("ps -eo args");
    assert.ok(
      !survivors.stdout.includes("sleep 300.5"),
      `the timed-out process outlived its deadline:\n${survivors.stdout}`,
    );
    assert.equal((await sandbox.exec("echo ok")).stdout.trim(), "ok");
  });
});

describe("live sandbox: network policy", () => {
  it("starts with no egress and can be opened and closed again mid-run", async (t) => {
    if (!ready(t)) return;
    const sandbox = (await createSandbox(newProvider())) as MutableNetworkSandbox;
    const resolve = "getent hosts example.com > /dev/null && echo RESOLVED || echo NO-DNS";

    assert.equal((await sandbox.exec(resolve)).stdout.trim(), "NO-DNS");

    // The clone -> lock down -> push lifecycle. This transition used to fail
    // outright: a container attached to `none` cannot be connected to a second
    // network, so `none` has to be disconnected first.
    await sandbox.setNetworkPolicy({ mode: "open" });
    assert.equal((await sandbox.exec(resolve)).stdout.trim(), "RESOLVED");

    await sandbox.setNetworkPolicy({ mode: "none" });
    assert.equal((await sandbox.exec(resolve)).stdout.trim(), "NO-DNS");
  });
});

describe("live sandbox: teardown", () => {
  it("leaves no container and no volume, and dispose() is idempotent", async (t) => {
    if (!ready(t)) return;
    const provider = newProvider();
    const sandbox = await createSandbox(provider);
    const volumeName = `cloud-agent-${sandbox.runId}`;

    await sandbox.dispose();
    await sandbox.dispose(); // must not throw, must not report a second failure

    await assert.rejects(docker.getContainer(sandbox.id).inspect(), /no such container/iu);
    await assert.rejects(docker.getVolume(volumeName).inspect(), /no such volume/iu);
    assert.equal(provider.liveCount, 0);
    await assert.rejects(sandbox.exec("echo"), /disposed/u);
  });
});

describe("live sandbox: reaper", () => {
  it("reaps an orphan, spares an active run, and never touches a live sandbox", async (t) => {
    if (!ready(t)) return;

    const orphanRunId = nextRunId();
    const activeRunId = nextRunId();
    const liveRunId = nextRunId();
    const labelsFor = (runId: string): Record<string, string> => managedLabels(runId);

    // A container and volume left behind by a worker that was SIGKILLed.
    await docker.createVolume({ Name: `cloud-agent-${orphanRunId}`, Labels: labelsFor(orphanRunId) });
    const orphan = await docker.createContainer({
      name: `cloud-agent-${orphanRunId}`,
      Image: "cloud-agent-sandbox:latest",
      Labels: labelsFor(orphanRunId),
      Cmd: ["sleep", "infinity"],
      HostConfig: { NetworkMode: "none" },
    });
    await orphan.start();

    // A volume belonging to a run the store still calls active.
    await docker.createVolume({ Name: `cloud-agent-${activeRunId}`, Labels: labelsFor(activeRunId) });

    // A sandbox this process is in the middle of using. The predicate calls
    // both it and the orphan dead, so the only thing that can save it is the
    // provider's own protected-id bookkeeping — which is the mechanism under
    // test here.
    const provider = newProvider({
      isRunActive: (runId: string) => runId !== orphanRunId && runId !== liveRunId,
    });
    const live = await createSandbox(provider, { runId: liveRunId });

    // Without a predicate the sweep treats every run as dead — that is the
    // documented single-worker boot behaviour, and the thing it must still
    // refuse to do is delete a sandbox the caller is holding. Asserted in a
    // dry run so no resource is removed to prove it.
    const managed = await docker.listContainers({
      all: true,
      filters: { label: [`${LABEL_MANAGED}=true`] },
    });
    const dry = await reapOrphanResources(docker, {
      dryRun: true,
      protectedContainerIds: [live.id],
      protectedVolumeNames: [`cloud-agent-${live.runId}`],
    });
    assert.equal(
      dry.containersReaped,
      managed.length - 1,
      "a predicate-less sweep claims everything managed except what the caller holds",
    );
    assert.equal(
      (await docker.listContainers({ all: true, filters: { label: [`${LABEL_MANAGED}=true`] } }))
        .length,
      managed.length,
      "dry run must not remove anything",
    );

    const reaped = await provider.reapOrphans();
    assert.equal(reaped, 1, "exactly the orphan container");

    await assert.rejects(orphan.inspect(), /no such container/iu);
    await assert.rejects(
      docker.getVolume(`cloud-agent-${orphanRunId}`).inspect(),
      /no such volume/iu,
    );
    // The active run's volume and the live sandbox both survive.
    await docker.getVolume(`cloud-agent-${activeRunId}`).inspect();
    assert.equal((await live.exec("echo alive")).stdout.trim(), "alive");

    await docker.getVolume(`cloud-agent-${activeRunId}`).remove({ force: true });
  });
});
