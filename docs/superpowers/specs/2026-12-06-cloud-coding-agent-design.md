# Cloud Coding Agent — Design

Date: 2026-12-06
Status: awaiting approval

## Intent and why

A Devin / Vorflux style cloud coding agent: a user connects a GitHub
repository, describes a task, a sandbox starts, an agent loop runs inside
it, logs stream back live, and a pull request is opened.

The owner is a JS/TS full-stack engineer who wants to learn DevOps and
infrastructure. Job search is the primary goal; a startup angle and
general depth are secondary. This project was chosen over the other
fifteen candidates because it is the one that forces the infrastructure
learning while staying on the owner's existing language and stack.

**The sandbox layer is the point of this project.** Everything else —
Express, Prisma, Redis, BullMQ, socket.io, AWS deploy — is work the owner
already does daily at provue-backend. If the sandbox ends up delegated,
the project has failed at its purpose even if the product works.

## Source specification

Follows the cloud agent described by Harkirat Singh in *10 AI Project
ideas in 30 minutes for the Vibe coding era* (2026-11-11, 5:02–6:32 and
11:57–12:12). His requirements:

| His point | Where it lands here |
|---|---|
| Sandboxing, work at the infrastructure layer | Sandbox manager |
| A UI where people come and start agents | Web UI |
| User gives the product access to their GitHub | GitHub integration |
| A machine or sandbox starts, agent loop runs inside it | Agent runner |
| Repo gets pulled, fix is made, PR opened | Run lifecycle |
| Agents keep running in background on Sentry / observability data | Week-6 stretch |
| Ping the right engineer, or open a PR that fixes it | Week-6 stretch |
| Absorbing work on-call engineers used to do | Context, not built |
| Long-running async tasks must not overwhelm the user | Week-6 stretch |
| **Notification filtering: what reaches the user vs. what is handled silently** | Week-6 stretch |

Prior art he named: **Devin**, **Vorflux** (whose 2.0 release is built
around async agents), and a LangChain blog post on what comes after the
agent loop is commoditised.

Why this project over the other fifteen, in his words: it is the most
difficult one and covers all the challenges, and *"if you're able to
build a cloud agent you can probably build all five of these projects."*

### One deliberate divergence from his spec

Harkirat says: *"To start off with though you already have the coding
agent loop over here, move that to the cloud."* He expects the CLI
agent's loop to be reused.

The owner chose independent repositories instead, with no shared code.
That decision stands — two standalone repositories tell two complete
stories in an interview, which serves the primary goal. The cost is that
the agent loop is written twice. This is recorded here so the choice is
visible rather than accidental.

## Goals

- GitHub App install and OAuth, repository access via installation token.
- Run lifecycle: user submits a task, a run is queued, a sandbox starts,
  the repo is cloned inside it, the agent loop runs, a branch is pushed
  and a PR opened.
- A sandbox manager the owner wrote: container spawn, per-run resource
  limits, network policy, idle timeout, forced cleanup on crash.
- Live log streaming from inside the sandbox to a browser.
- A minimal web UI: start a run, watch it, follow the PR link.
- Deployed on AWS, not only localhost.

## Non-goals

- Multi-tenant billing, quotas, teams.
- Horizontal autoscaling across many hosts. A single host is acceptable
  and is the right scope for the time available.
- A polished UI. Functional is enough; this is an infrastructure project.
- Async / proactive agents that watch Sentry and open PRs unprompted.
  This is the genuinely novel frontier Harkirat points at, and it is
  listed as a week-6 stretch, not a commitment.

## Anti-goals

These would mean failure even if the product demos well:

- A thin wrapper over E2B or any managed sandbox provider, shipped as the
  final state. That is the exact outcome the project exists to avoid.
- A localhost-only demo. Not being deployed removes the infrastructure
  claim the project is meant to support.

## Constraints

- TypeScript on Node. AWS.
- 4 to 4.5 weeks, part-time, after the CLI agent project completes.
- Independent repository. Shares no code with the CLI agent project; this
  was decided explicitly. The agent loop is rebuilt here.

## Approaches considered

**E2B SDK.** Managed sandboxes, running in about two days. Rejected as
the end state: the infrastructure layer belongs to someone else, so the
owner writes a wrapper and learns nothing about the part they wanted to
learn.

**Own Docker-based control plane.** Containers on one EC2 or ECS host,
with spawn, kill, timeout, cleanup, resource limits, network isolation
and volume mounting all owned. This is what Devin and Vorflux do, at
small scale. **Chosen.**

**Firecracker microVMs.** What E2B and AWS Nitro actually run on. The
real thing, and rejected on time: it would consume the entire budget and
the agent loop would never get built.

**Chosen path, in detail.** Start on E2B in week 1 so the agent loop is
unblocked immediately, then replace it with the owner's own Docker layer
in week 3. The swap is deliberate: having built against both, the owner
can speak to the difference between managed and self-built sandboxing,
which is a strong interview answer and costs little extra.

This implies the sandbox layer sits behind an interface from day one, so
the swap is a change of implementation rather than a rewrite.

## The design

### Services

Express API. Prisma on Postgres for users, repositories, runs and sandbox
records. BullMQ on Redis for the run queue. socket.io for log streaming.
All of these mirror provue-backend, so they are low-risk and fast.

### Sandbox manager

The core of the project. An interface with two implementations:

- `E2BSandbox` — week 1, scaffolding, discarded or kept as a comparison.
- `DockerSandbox` — week 3 onward, via `dockerode`.

Responsibilities: create a container from a prepared image, mount a
working volume, apply CPU and memory limits, apply a network policy,
stream stdout and stderr, enforce an idle timeout, and guarantee cleanup
even when the agent process crashes or the host restarts.

Cleanup guarantees are the part most likely to be underestimated. Orphan
containers after a crash are the expected first bug.

### Agent runner

The agent loop runs *inside* the sandbox, not in the API process. It
reaches the model over the network and uses tools that act on the mounted
repository. Built fresh for this project, per the independence decision.

### GitHub integration

A GitHub App rather than a personal access token: installation tokens are
scoped and expire, which is the correct pattern and a better thing to
have built. Clone with the installation token, create a branch, commit,
push, open a PR.

### Web UI

Start a run, watch streaming logs, see status and the resulting PR link.
Framework choice left to the builder.

### Deployment

Single EC2 host running Docker, since the control plane needs the Docker
socket. ECS is a possible later step. The owner already runs ECS tasks,
supervisord and CodeBuild at provue-backend, so this is familiar ground
being extended rather than new territory.

## Rough shape of the weeks

This is an estimate for sizing, not a plan. The plan comes next.

1. Agent loop running against E2B, end to end on one repo.
2. GitHub App, clone, branch, commit, PR.
3. Own Docker sandbox layer, swapped in behind the interface.
4. Log streaming, run lifecycle, failure and cleanup paths.
5. Deploy to AWS, minimal UI.
6. Stretch only: async agent reading CloudWatch or Sentry.

## Left to the builder

- Web UI framework and shape.
- The sandbox container image contents.
- Auth for the app's own users, as distinct from GitHub App installation.
- Log transport detail between the sandbox and the API process.
- Retry and failure semantics for a run that dies mid-flight.
