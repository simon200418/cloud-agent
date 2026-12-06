# Architecture

One sentence: an HTTP request becomes a row, a row becomes a queued job, a
job becomes a container, and the container becomes a pull request.

The sandbox layer is the point of this project. Everything else (Express,
Prisma, BullMQ, socket.io) is conventional and deliberately so, chosen
because it is low-risk and gets out of the way of the part that is not.

---

## The shape

```
  browser                 control plane (host processes)          Docker daemon
 ┌────────┐      ┌──────────────────────────────────────────┐   ┌──────────────┐
 │        │      │                                          │   │              │
 │  web/  │─POST─┼─▶ API (Express)                          │   │              │
 │        │      │     │                                    │   │              │
 │        │      │     ├─(1) write Run row ───────▶ Postgres│   │              │
 │        │      │     └─(2) enqueue job ─────────▶ Redis   │   │              │
 │        │      │                                   │BullMQ│   │              │
 │        │      │                                   ▼      │   │              │
 │        │      │ (3) Worker ◀──────────────────────┘      │   │              │
 │        │      │     │                                    │   │              │
 │        │      │     │ (4) provider.create(spec) ─────────┼──▶│  sandbox     │
 │        │      │     │                                    │   │  container   │
 │        │      │     │ (5) clone  ── network: allowlist ──┼──▶│  /workspace  │
 │        │      │     │ (6) install deps                   │   │   /repo      │
 │        │      │     │ (7) LOCK NETWORK DOWN ─────────────┼──▶│  non-root    │
 │        │      │     │ (8) agent loop  ◀── exec ──────────┼──▶│  uid 10001   │
 │        │      │     │ (9) verify (tests)                 │   │              │
 │        │      │     │(10) restore network, push ─────────┼──▶│              │
 │        │      │     │(11) open PR ──────────────▶ GitHub │   │              │
 │        │      │     │(12) dispose()  ALWAYS ─────────────┼──▶│  (gone)      │
 │        │      │     │                                    │   │              │
 │   UI   │◀─ws──┼─ socket.io ◀── Redis pub/sub ◀── LogBus ◀┘   │              │
 └────────┘      └──────────────────────────────────────────┘   └──────────────┘
                                   │
                                   └── every log line also persisted to Postgres
                                       so a late browser can replay
```

The API and the worker are separate OS processes. A run that wedges the
worker must not take the HTTP surface down with it, and the boundary is
easier to keep honest when it is visible in two terminals.

Neither of them runs inside Docker. The control plane needs the Docker
daemon socket to create sandboxes, and handing a container that socket hands
it the host. So the control plane stays outside, and only Postgres and Redis
go in. Production uses the same split.

---

## The request path, step by step

**1. `POST /api/runs`.** Authenticated by a bearer token, validated by a zod
schema (`createRunSchema` in `src/server/routes/runs.ts`): an
`installationId` (the GitHub installation, a number), `repoFullName`
(`owner/repo`), `baseBranch`, and `task`, the user's own words, up to 20,000
characters. Bad input is rejected here with field-level detail; nothing
downstream re-validates.

**2. The Run row.** A `Run` is written to Postgres with status `queued`. This
row, not the queue entry, is the durable record of the run. Everything after
this point can be lost and retried; the row is what the user comes back to.

**3. The BullMQ job.** `{ runId, request }` is added to the `runs` queue. The
API's job ends here: it returns 201 with the run.

Retries are configured for infrastructure flakes, not for agent failures:
three attempts, exponential backoff from ten seconds. A run where the agent
simply failed is marked `failed` by the worker and does not throw, so it
never retries and never burns a second hour of sandbox time.

**4. The worker picks it up.** `src/worker/pipeline.ts` is the state machine:

```
queued → starting → cloning → running → verifying → pushing → succeeded
                                                            ↘ failed
                                                            ↘ cancelled
                                                            ↘ timed_out
```

(`verifying` is an internal phase, not a persisted `RunStatus`; it is
reported to the log stream while the row stays `running`.)

Every transition is published to the LogBus and written to the Run row. A
user watching in a browser sees the whole run without anyone reading a
server log.

**5. The sandbox is provisioned.** The worker builds a `SandboxSpec` (image,
CPU and memory limits, lifetime and idle deadlines, network policy, the
secrets to inject, the workdir) and calls `provider.create(spec)`. The
container is created from the prebuilt sandbox image, running as uid 10001,
with a working volume mounted at `/workspace`, and stamped with
`cloud-agent.managed=true`, `cloud-agent.run-id` and
`cloud-agent.created-at`.

Those labels are not metadata. They are the cleanup mechanism; see "Cleanup"
below.

**6. The repo is cloned.** The GitHub service mints a short-lived
installation token (scoped to the repositories the user installed on,
expiring in about an hour, never persisted) and the sandbox clones over
HTTPS into `/workspace/repo`, then creates the head branch. The network
policy at this moment is an allowlist: `github.com`, `api.github.com`,
`api.anthropic.com`, `registry.npmjs.org`.

**7. Dependencies are installed.** Still inside this allowlist window, on
purpose. This is the last moment the sandbox can reach a package registry.

**8. The network is locked down.** Before the agent writes a single line, the
policy is tightened to `api.anthropic.com` and nothing else. The agent can
reach the model and reach nothing else.

**9. The agent loop runs, inside the sandbox.** Not in the worker process.
The loop reads files, edits files, runs commands, all against the mounted
repository, bounded by a step cap, a per-command timeout, and the sandbox's
own lifetime and idle deadlines. Cancellation is polled between steps via a
Redis channel, so a user clicking cancel stops a run that is mid-loop.

**10. Verify.** The project's own test command runs in the sandbox. A red
suite gives the agent a bounded number of repair attempts
(`maxRepairAttempts`, default 2) rather than shipping a broken branch or
giving up on the first failure.

**11. Push and PR.** The network is restored to the git allowlist, the branch
is committed as `cloud-agent[bot]` and pushed, and a pull request is opened
against the base branch. The URL goes onto the Run row and into the log
stream.

**12. Dispose, always.** The sandbox is disposed on every exit path:
success, failure, timeout, cancellation, or a throw nobody predicted. It is
a `finally` block, and `PipelineOutcome.sandboxDisposed` reports whether it
ran, so the invariant is testable rather than hoped for.

Throughout, log lines take two routes: Redis pub/sub for live fan-out to
every browser watching, and Postgres for the durable copy that a browser
connecting late replays. The live path is deliberately lossy under
back-pressure; the durable path is not.

---

## The SandboxProvider seam

`src/types.ts` defines two interfaces and the whole project hangs off them:

```ts
interface SandboxProvider {
  readonly name: "e2b" | "docker";
  create(spec: SandboxSpec): Promise<Sandbox>;
  reapOrphans(): Promise<number>;
}

interface Sandbox {
  exec(command, options?): Promise<ExecResult>;
  logs(): Readable;
  writeFile(path, contents): Promise<void>;
  readFile(path): Promise<string>;
  dispose(): Promise<void>;
}
```

**Why the seam exists.** The plan is to run on E2B in week 1 and replace it
with a self-built Docker control plane in week 3. That is a sequencing
decision with a trap in it: if the sandbox layer is not behind an interface
from day one, the swap is a rewrite, the rewrite is expensive, and the
expensive thing is the one that gets cut when time runs short. The project
then ships as a wrapper over somebody else's infrastructure, which is the
exact outcome it exists to avoid.

With the seam, the swap is a different constructor and nothing above it
changes. `src/worker/pipeline.ts` takes a `SandboxProvider` as a dependency
and has no idea which one it got.

The secondary payoff is real but smaller: having built against both, you can
describe the difference between managed and self-built sandboxing from
experience rather than from a blog post.

**`E2BSandboxProvider`** is the week-1 scaffold. It unblocks the agent loop
on day one and is kept afterwards only as a comparison.

**`DockerSandboxProvider`** is the real one, built on `dockerode` against the
host daemon. It owns container creation from a prepared image, the working
volume, CPU and memory limits, the network policy and its mid-run changes,
stdout and stderr streaming, the idle and lifetime deadlines, and cleanup.

Two details of the interface are load-bearing and worth noticing:

- `dispose()` is documented as **idempotent** and safe on an already-dead
  sandbox. Cleanup code runs on paths where the state is unknown; a
  `dispose()` that throws on a second call turns one failure into two.
- `reapOrphans()` lives on the **provider**, not on an individual sandbox.
  It is called on boot. A sandbox object cannot clean up after a process
  that no longer exists; only something that queries the daemon can.

---

## Network lockdown

`NetworkPolicy` has three modes: `none`, `allowlist` with a host list, and
`open` (development only, never a default).

A run uses two of them at different moments:

| Phase | Policy | Reachable |
|---|---|---|
| clone, dependency install | allowlist | github.com, api.github.com, api.anthropic.com, registry.npmjs.org |
| **agent loop, verify** | **allowlist** | **api.anthropic.com only** |
| push, PR | allowlist | git hosts again |

**The posture, stated plainly.** The repository is preloaded and the
dependencies are installed *before* the agent starts, and then the network
is taken away for the phase where a language model decides what commands to
run. The agent works offline against a complete working tree.

This mirrors how OpenAI's Codex cloud sandboxes behave: the repository and
its dependencies are made available up front, and the agent then runs with
network access disabled by default. It is a good posture and the reasoning
is the same here.

What it buys:

- **Exfiltration.** The sandbox holds a live installation token and an API
  key. Prompt injection from repository content (a README, a test fixture, a
  dependency's postinstall script) is a real attack, and with no route out
  there is nowhere for a stolen credential to go.
- **Reproducibility.** A run cannot silently depend on a package published
  halfway through it, or fail because a registry was slow. The dependency
  set is fixed at install time.
- **Blast radius.** A compromised sandbox cannot reach your other hosts, the
  Docker daemon, the metadata service on a cloud VM, or anything else on the
  network.

What it costs, honestly: the agent cannot install a package it discovers it
needs halfway through, and cannot fetch documentation. That trade is taken
deliberately. If a run genuinely needs a package, it belongs in the
pre-lockdown install step or in the sandbox image.

The lockdown is enforced by the provider, not by asking the agent nicely.
Providers that can change policy mid-run implement `setNetworkPolicy`; a
provider that cannot says so in the log rather than pretending, so the run
is never quietly less isolated than the log claims.

The container itself is hardened independently of the network: non-root
(uid 10001), no Docker socket, no host mounts, and an image complete enough
that a run never needs `apt-get` at runtime.

---

## Cleanup

Orphaned containers after a crash are the expected first bug. They get three
overlapping defences, because any one of them can be the thing that failed.

1. **The `finally` block** in the pipeline. Covers every way a *run* can
   end.
2. **`reapOrphans()` on worker boot.** Covers the case where the *control
   plane* died. `shouldReap` in `src/sandbox/reaper.ts` removes a managed
   container whose run id is not in the active set, and refuses to touch
   anything without the `cloud-agent.managed=true` label.
3. **`make reap`.** The manual escape hatch, label-filtered the same way,
   for when restarting the worker is not an option.

The label filter is the entire safety mechanism in defences 2 and 3. A
sandbox container created without it is invisible to cleanup, which is the
leak rather than the fix.

The `Sandbox` table in Postgres exists for the same reason: `externalId` plus
`disposedAt` is a record the daemon's own state can be checked against.

---

## Module map

| Path | Responsibility |
|---|---|
| `src/types.ts` | Every shared contract. The only file the others depend on |
| `src/server/` | Express app, routes, socket.io log gateway, dev auth placeholder |
| `src/queue/` | The `runs` BullMQ queue and the cancel channel |
| `src/worker/pipeline.ts` | The run state machine, start to PR |
| `src/sandbox/` | Sandbox image definition, orphan reaping, the Docker provider |
| `src/runner/` | The agent loop and its tools. Runs inside the sandbox |
| `src/github/` | App auth, token minting and caching, secret redaction, webhook verification, checkout, PR creation |
| `src/logbus/` | Redis pub/sub fan-out plus durable history |
| `prisma/schema.prisma` | User, Installation, Run, Sandbox, LogLine |
| `docker/sandbox.Dockerfile` | The image agent runs execute inside |
| `web/` | Minimal UI: start a run, watch it, follow the PR link |

---

## Things worth knowing that are not obvious from the code

**Secrets are redacted structurally, not by convention.** `SecretRegistry` in
`src/github/app.ts` remembers every minted token and the private key, and
`redact()` strips them from anything logged or thrown. It also matches token
*shapes* (`ghp_`, `v1.`, `x-access-token:`, PEM blocks) so a credential the
registry never saw still does not reach a log line that streams to a browser.

**Installation tokens are cached with a five-minute safety margin.** A token
is dropped five minutes before GitHub says it expires, so no request can
race the clock, and concurrent requests for the same installation share one
in-flight mint instead of stampeding.

**Webhook bodies are verified against the raw bytes.** Re-serialized JSON
does not produce the same HMAC. The comparison is constant-time and a length
mismatch returns false rather than throwing, because throwing leaks a bit.

**Auth is a development placeholder.** `createDevAuthenticator` treats the
bearer token as a user id and checks it against an allowlist. It keeps the
routes closed during development. It is not authentication, and it is
marked `TODO(auth)` in the source.
