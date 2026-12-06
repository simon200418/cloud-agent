# cloud-agent

A Devin-style cloud coding agent. Connect a GitHub repository, describe a
task, and a sandboxed agent clones the repo, does the work, runs the tests
and opens a pull request while you watch the logs stream.

The sandbox layer is the point. Express, Prisma, BullMQ and socket.io are
here because they are boring; the container control plane is here because it
is not.

## The flow

```
  you type a task                   you watch it happen              you get this
 ┌──────────────────────┐          ┌──────────────────────┐        ┌───────────────┐
 │ repo  owner/repo     │          │ cloning   ✓  0:04    │        │  PR #47 open  │
 │ base  main           │  ──────▶ │ installing✓  0:51    │ ─────▶ │  3 files      │
 │                      │          │ agent     ▸  2:18    │        │  tests green  │
 │ "add retries to the  │          │   reading src/api.ts │        │               │
 │  fetch helper"       │          │   editing src/api.ts │        │  by           │
 │                      │          │ verifying ✓  3:40    │        │  cloud-agent  │
 │          [ start ]   │          │ pushing   ✓  3:52    │        │  [bot]        │
 └──────────────────────┘          └──────────────────────┘        └───────────────┘
```

One HTTP POST, one row in Postgres, one BullMQ job, one container that is
destroyed on every exit path, one pull request.

## Quickstart

```bash
git clone <this repo> cloud-agent && cd cloud-agent
npm install
cp .env.example .env        # then fill in three values
make up                     # Postgres 16 + Redis 7
make db-migrate
make sandbox-image
make dev                    # terminal 1: API
make worker                 # terminal 2: worker
```

That skips the parts that actually take time. **Read
[docs/SETUP.md](docs/SETUP.md)** for the real walkthrough, including the
smoke test that ends in a pull request and a troubleshooting section for
every way this falls over.

Registering the GitHub App is the step most likely to block you.
**[docs/GITHUB_APP.md](docs/GITHUB_APP.md)** is a numbered walkthrough of it.

How the pieces fit together: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

`make` on its own lists every command.

## Modules

| Path | What it is |
|---|---|
| `src/types.ts` | Every shared contract, including the `SandboxProvider` seam |
| `src/server/` | Express API, routes, socket.io log gateway |
| `src/queue/` | BullMQ `runs` queue and the cancel channel |
| `src/worker/` | The run state machine: clone, agent, verify, push, PR |
| `src/sandbox/` | Container control plane, sandbox image, orphan reaper |
| `src/runner/` | The agent loop and its tools, running inside the sandbox |
| `src/github/` | App auth, scoped tokens, webhooks, checkout, PR creation |
| `src/logbus/` | Redis pub/sub fan-out plus durable log history |
| `prisma/` | Schema: User, Installation, Run, Sandbox, LogLine |
| `docker/` | The sandbox image agent runs execute inside |
| `web/` | Minimal UI: start a run, watch it, follow the PR link |
| `test/` | `make check` runs what CI runs |

## Status: what is not built

This is a learning project with explicit non-goals, listed in
`docs/superpowers/specs/2026-12-06-cloud-coding-agent-design.md`. Repeating
them here so nothing above reads as a claim it is not making.

**Not built, and not planned:**

- **No authentication.** `createDevAuthenticator` treats the bearer token as
  a user id and checks it against an allowlist. It keeps routes closed in
  development. It is not auth, it is marked `TODO(auth)` in the source, and
  the app must not face the public internet as it stands.
- **No multi-tenancy, billing, quotas or teams.** Any authenticated user can
  start a run and spend your Anthropic budget.
- **No horizontal autoscaling.** One worker on one host. Concurrency is
  bounded by that host's CPU, memory and disk.
- **No multi-host scheduling.** The control plane talks to one local Docker
  daemon. There is no placement, no draining, no failover.
- **No polished UI.** `web/` is functional and nothing more. This is an
  infrastructure project.
- **No proactive agents.** Nothing watches Sentry or CloudWatch and opens
  PRs unprompted. That is listed as a stretch, not a commitment.

**Known rough edges:**

- A worker killed mid-run leaves its container behind until the next worker
  boot or a `make reap`. The design doc calls this the expected first bug;
  see the cleanup section in `docs/ARCHITECTURE.md`.
- The sandbox image name has one source of truth, `CONFIG_DEFAULTS.SANDBOX_IMAGE`
  in `src/config.ts`; the Makefile tag matches it and `SANDBOX_IMAGE` in `.env`
  overrides it. See step 7 of `docs/SETUP.md`.
- Deployment is a single EC2 host running Docker, because the control plane
  needs the daemon socket. ECS is a possible later step, not a current one.
