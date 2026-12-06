# Deploying cloud-agent on a single EC2 host

This is the whole deployment story: one Ubuntu 24.04 box, Docker on it,
Postgres and Redis in containers, and the control plane running directly on
the host under systemd.

Read [The Docker socket problem](#the-docker-socket-problem) first. It is
the reason this document exists in the shape it does, and it is the one
decision here that is genuinely about infrastructure rather than about
following a recipe.

---

## Contents

- [The Docker socket problem](#the-docker-socket-problem)
- [What runs where](#what-runs-where)
- [Prerequisites](#prerequisites)
- [Security group rules](#security-group-rules)
- [Where secrets live](#where-secrets-live)
- [First deploy](#first-deploy)
- [Releases and rollback](#releases-and-rollback)
- [Running migrations](#running-migrations)
- [Watching logs](#watching-logs)
- [Cleaning up orphaned sandboxes](#cleaning-up-orphaned-sandboxes)
- [What this setup does not do](#what-this-setup-does-not-do)

---

## The Docker socket problem

This application's control plane creates containers. That is its job: a user
submits a task, and the control plane starts a sandbox container, runs an
agent loop inside it, and tears it down. It does this through `dockerode`,
which talks to the Docker daemon over a unix socket at `/var/run/docker.sock`.

So the control plane needs access to that socket. There is no version of
this product that does not.

**Access to the Docker socket is root on the host.** Not "a risk", not
"close to root" — root, directly, by design. The Docker daemon runs as root
and will do what the socket tells it. Anyone who can reach the socket can
run:

```bash
docker run -v /:/host -it alpine chroot /host sh
```

and they now have a root shell on the real filesystem. No password, no
`sudo` entry in the audit log, no kernel exploit. The container runtime did
exactly what it was asked. This is documented upstream; it is not a bug and
it will not be fixed, because the Docker API is an API for doing root
things.

Two consequences follow, and they are the shape of this whole directory.

### 1. The control plane runs on the host, not in a container

The tidy-looking option is to containerise everything — put the API and the
worker in the image built by the repository's `Dockerfile`, and bind-mount
`/var/run/docker.sock` into them:

```yaml
# DON'T. This is the thing being argued against.
volumes:
  - /var/run/docker.sock:/var/run/docker.sock
```

That pattern is everywhere in blog posts and it is a real pattern, but be
clear about what it buys and what it costs.

It costs: the container is no longer a security boundary. A remote code
execution bug in the Express API becomes host root in one step, because the
attacker inherits the socket. All the hardening in the image — non-root
user, read-only filesystem, dropped capabilities — is decoration, because
none of it constrains what the process can ask the *daemon* to do. You have
the appearance of isolation and none of the substance, which is worse than
having neither, because you will reason as though the boundary is there.

It buys: a uniform packaging story, and nothing else here. The control plane
has no awkward dependencies, so "it runs the same everywhere" is already
true of `/usr/bin/node dist/index.js`.

So the control plane runs on the host as a systemd service. The service
account is in the `docker` group, which is the same privilege — but it is
*stated* rather than disguised, it is confined to one account that owns
nothing else and cannot be logged into, and nobody reading the deployment
will mistake a container boundary for a security boundary that does not
exist.

**That is why `cloud-agent.service` exists alongside the `Dockerfile`.** The
image is still useful: local parity, CI, and any future process that does
not touch Docker. It is simply not how the control plane is deployed.

### 2. The sandbox boundary is the one that has to hold

The control plane is privileged. Therefore the boundary that matters is the
one between the *agent* and everything else — because the agent is running
model-generated code against someone's repository, and that is the untrusted
part of this system.

`docker/sandbox.Dockerfile` is built that way, and the control plane's
container-creation options are where it is enforced: non-root user, no
socket mount, no host bind mounts, CPU and memory limits, a network policy,
an idle timeout, and the `cloud-agent.managed=true` label that makes cleanup
possible. If a sandbox can reach the Docker socket, this entire argument
collapses and an agent run becomes host root. That is the invariant to
protect in code review.

### Where this goes next, if it needs to

Three real options, in increasing order of cost, listed so the current
choice reads as a position rather than an oversight:

- **Rootless Docker or Podman.** The daemon runs as an unprivileged user, so
  socket access is no longer host root. Real mitigation, real friction
  (cgroups, networking and storage drivers all behave differently).
- **A privilege-separated spawner.** The API never touches the socket; a
  tiny separate service does, exposing only "create a sandbox from *this*
  image with *these* limits" and refusing everything else. The API's blast
  radius shrinks to the spawner's API surface. This is the natural next step
  and it is not large.
- **Firecracker microVMs.** A hypervisor boundary instead of a kernel
  namespace one. What E2B and Fargate actually run. Considered and rejected
  on time in the design doc.

---

## What runs where

```
EC2 instance (Ubuntu 24.04)
│
├─ systemd
│   ├─ cloud-agent.service          Express API      (host process, node)
│   ├─ cloud-agent-worker.service   BullMQ worker    (host process, node)
│   └─ docker.service
│
└─ dockerd
    ├─ cloud-agent-postgres    127.0.0.1:5432   named volume
    ├─ cloud-agent-redis       127.0.0.1:6379   named volume
    └─ sandbox containers      created per run, labelled cloud-agent.managed=true
```

The split is: **stateful and boring runs in Docker; privileged and
Docker-controlling runs on the host.**

The API and the worker are two units rather than one process because a run
that wedges the worker must not take the HTTP API down with it. They share
an image and a codebase and differ only in entrypoint.

Postgres and Redis are in containers on the same host, reached over
loopback. They publish nothing to the outside — on a production host they
should ideally publish nothing at all and be reached over the Docker network
only. Moving Postgres to RDS later changes one environment variable.

---

## Prerequisites

- An EC2 instance, Ubuntu 24.04. `t3.small` (2 vCPU / 2GB) is the floor —
  Postgres, Redis, two Node processes and a sandbox each want memory.
  `t3.medium` is the comfortable choice.
- At least 30GB of EBS. Docker images, sandbox layers and Postgres data all
  live here, and a full disk is the most common way a small host fails.
- A key pair you hold, and an Elastic IP if the address needs to be stable
  (a stop/start without one gives you a new public IP and a broken GitHub
  webhook).

---

## Security group rules

The security group is the real firewall here — it sits in front of the host,
outside anything a compromised process can reconfigure. `ufw` on the
instance is not a substitute: Docker publishes ports by writing iptables
rules that sit in front of ufw's chains, so a container published to
`0.0.0.0` is reachable even when ufw swears the port is closed.

**Inbound**

| Port | Source | Why |
|---|---|---|
| 22 (SSH) | your IP only, as `x.x.x.x/32` | Never `0.0.0.0/0`. An SSH port open to the internet collects thousands of credential-stuffing attempts a day. Prefer AWS Systems Manager Session Manager and open no SSH port at all. |
| 443 (HTTPS) | `0.0.0.0/0` | The web UI and the GitHub webhook endpoint. |
| 80 (HTTP) | `0.0.0.0/0` | Only for the ACME challenge and a redirect to 443. |

**Nothing else.** In particular:

- **5432 and 6379 are not in that table and must never be.** They are
  published to `127.0.0.1` by `docker-compose.yml`, so there is nothing to
  open; a security group rule for them would be the second half of a
  mistake. An exposed Redis is not a database someone might guess into — it
  has no authentication by default and the standard attack writes an SSH key
  into the host's `authorized_keys` using Redis' own `CONFIG SET` and `SAVE`.
- **Port 3000 is not open.** The Node process binds loopback and a reverse
  proxy (nginx or Caddy) terminates TLS and forwards to it. Exposing 3000
  directly means serving plain HTTP, which means GitHub webhook payloads and
  session cookies crossing the internet in clear text.

**Outbound**

Default allow-all is acceptable to start, and worth narrowing later: the
host needs GitHub (API, and git over HTTPS), the model provider's API, and
the apt/npm/Docker registries. Note what the *sandboxes* need, which is a
separate question — a run with network policy `none` needs none of it, and
that policy is enforced by the control plane's container options, not by
this security group.

---

## Where secrets live

**In `/etc/cloud-agent/cloud-agent.env`, owned `root:cloud-agent`, mode
`0640`.** Root writes it; the service account reads it; no other user on the
box can open it. `bootstrap.sh` creates it as a template and will never
overwrite an existing one.

The systemd unit loads it with `EnvironmentFile=`. Four places secrets must
*not* go, and why:

- **Not in the unit file as `Environment=` lines.** Unit file contents are
  world-readable through `systemctl show cloud-agent`. Any user on the host
  can read them, and so can anything that shells out.
- **Not in the git repository.** `.env` and `*.pem` are in `.dockerignore`
  for the image, and belong in `.gitignore` too. A secret committed and then
  reverted is still in the history, and still in every clone.
- **Not in the Docker image.** Image layers are immutable: a secret copied
  in and deleted by a later instruction is still present in the layer that
  added it, and `docker history` will show it.
- **Not in shell history.** `export GITHUB_WEBHOOK_SECRET=...` on the
  command line lands in `~/.bash_history` and in the process list, where
  every user on the box can see it via `ps`.

`EnvironmentFile` is parsed by systemd, not by a shell. Plain `KEY=value`,
no `export`, no `$VAR` expansion, no command substitution, and **no
multi-line values**. That last one matters for the GitHub App's PEM private
key: put it on one line with literal `\n` between lines, which
`normalizePrivateKey` in `src/config.ts` converts back. Produce that line
with:

```bash
awk 'BEGIN{ORS="\\n"}1' app.private-key.pem
```

### The variables

`src/config.ts` is the authority — it validates each of these at boot and
fails with a per-variable message rather than letting a missing value
surface later as something unrelated. The list below mirrors it.

| Variable | Required | Default | Notes |
|---|---|---|---|
| `NODE_ENV` | no | `development` | set to `production` |
| `PORT` | no | `3000` | bound on loopback, proxied |
| `LOG_LEVEL` | no | `info` | pino level |
| `DATABASE_URL` | **yes** | — | Postgres, over loopback |
| `REDIS_URL` | **yes** | — | BullMQ queue and log pub/sub |
| `GITHUB_APP_ID` | **yes** | — | numeric, from the App settings page |
| `GITHUB_PRIVATE_KEY` | **yes** | — | PEM, `\n`-escaped onto one line |
| `GITHUB_WEBHOOK_SECRET` | **yes** | — | verifies `X-Hub-Signature-256` |
| `ANTHROPIC_API_KEY` | **yes** | — | used by the agent loop in the sandbox |
| `SANDBOX_PROVIDER` | no | `docker` | `docker` or `e2b` |
| `SANDBOX_IMAGE` | no | `cloud-agent-sandbox:latest` | built by `make sandbox-image` |
| `SANDBOX_CPUS` | no | `2` | per sandbox, not per host |
| `SANDBOX_MEMORY_MB` | no | `2048` | per sandbox, not per host |
| `SANDBOX_MAX_LIFETIME_SEC` | no | `3600` | wall-clock cap on a run |
| `SANDBOX_IDLE_TIMEOUT_SEC` | no | `300` | cap on a run producing no output |

The last four are the capacity model of this host, so do the arithmetic
before changing them: with the defaults, three concurrent runs want 6GB and
6 vCPU for sandboxes *alone*, before Postgres, Redis and two Node processes.
On a `t3.medium` (2 vCPU / 4GB) that is already oversubscribed. Memory
oversubscription on a single host does not degrade gracefully — the kernel
OOM killer picks a victim, and it may well pick Postgres.

**When this host is no longer the whole world,** move these to AWS Secrets
Manager or SSM Parameter Store and have the service fetch them at start. The
win is rotation and an audit trail, not secrecy — a file at `0640` on a host
only you can reach is already a reasonable place for a secret.

---

## First deploy

### 1. Provision the host

```bash
scp -r deploy ubuntu@<host>:/tmp/
ssh ubuntu@<host> 'sudo bash /tmp/deploy/bootstrap.sh'
```

Installs Docker Engine and Node 20, creates the `cloud-agent` user, lays out
`/opt/cloud-agent`, and caps the journal, logrotate and Docker's own
container logs. Safe to run twice; every step checks for its own result
first.

It deliberately stops short of deploying, installing the units, or starting
anything — provisioning and releasing should be able to fail independently.

### 2. Fill in the secrets

```bash
# Turn the GitHub App PEM into the single escaped line the env file needs
awk 'BEGIN{ORS="\\n"}1' app.private-key.pem

sudo vim /etc/cloud-agent/cloud-agent.env   # paste it as GITHUB_PRIVATE_KEY=
sudo chmod 0640 /etc/cloud-agent/cloud-agent.env
sudo chown root:cloud-agent /etc/cloud-agent/cloud-agent.env
```

Editors sometimes rewrite permissions on save; the `chmod`/`chown` after
editing is cheap insurance against a `0644` secrets file.

### 3. Build and upload a release

Build on the host for simplicity at this scale (building on CI and shipping
a tarball is the better long-term shape; one is a prerequisite for the other
only in effort):

```bash
RELEASE=$(date -u +%Y%m%dT%H%M%S)
ssh ubuntu@<host> "sudo -u cloud-agent git clone <repo> /opt/cloud-agent/releases/$RELEASE"
ssh ubuntu@<host> "cd /opt/cloud-agent/releases/$RELEASE \
  && sudo -u cloud-agent npm ci \
  && sudo -u cloud-agent npx prisma generate \
  && sudo -u cloud-agent npm run build"
```

### 4. Start the backing services and build the sandbox image

```bash
cd /opt/cloud-agent/releases/$RELEASE
sudo -u cloud-agent docker compose up -d --wait
sudo -u cloud-agent make sandbox-image
```

`--wait` blocks until the healthchecks pass, so the migration in the next
step does not race Postgres' startup.

The sandbox image must exist before the first run. The control plane does
not build it on demand, and a run against a missing image fails fast — which
is the correct behaviour, not a gap.

### 5. Run migrations, then point `current` at the release

```bash
cd /opt/cloud-agent/releases/$RELEASE
sudo -u cloud-agent --preserve-env=DATABASE_URL npx prisma migrate deploy

sudo ln -sfn /opt/cloud-agent/releases/$RELEASE /opt/cloud-agent/current
```

`ln -sfn` matters: `-n` stops `ln` from following an existing symlink and
creating the new link *inside* the old target directory, which is a
memorable way to break a deploy.

### 6. Install and start the units

```bash
sudo cp /opt/cloud-agent/current/deploy/cloud-agent.service /etc/systemd/system/

# The worker is the same file with a different ExecStart.
sudo sed -e 's|dist/index.js|dist/worker/index.js|' \
         -e 's|control plane (API)|run worker|' \
  /etc/systemd/system/cloud-agent.service \
  | sudo tee /etc/systemd/system/cloud-agent-worker.service >/dev/null

sudo systemctl daemon-reload
sudo systemctl enable --now cloud-agent cloud-agent-worker
sudo systemctl status cloud-agent --no-pager
```

`daemon-reload` is required after any unit file change. Without it systemd
keeps running the version it parsed at boot, and you will debug code that is
not executing.

### 7. Put TLS in front

Install nginx or Caddy, terminate TLS, proxy to `127.0.0.1:3000`. Caddy
obtains and renews a certificate with no further configuration, which is one
fewer cron job to forget. Make sure the proxy passes WebSocket upgrade
headers — socket.io falls back to long-polling when it cannot upgrade, which
looks like "logs are slow and sometimes stall" rather than like a
misconfiguration.

---

## Releases and rollback

```
/opt/cloud-agent/
├─ releases/
│  ├─ 20261206T101500/   <- current
│  └─ 20261206T093000/   <- previous
├─ current -> releases/20261206T101500
└─ shared/               state that must survive a release
```

A deploy unpacks a new directory and moves the symlink. A rollback moves the
symlink back:

```bash
ls -1 /opt/cloud-agent/releases          # pick the previous one
sudo ln -sfn /opt/cloud-agent/releases/20261206T093000 /opt/cloud-agent/current
sudo systemctl restart cloud-agent cloud-agent-worker
```

Seconds, and it does not depend on a build or a network fetch succeeding at
the worst moment. Keep the last three or four releases; delete older ones
when disk gets tight.

**Database migrations do not roll back with the symlink.** This is the thing
that makes rollback hard, and no deployment tool solves it for you. The
discipline that does:

- Migrations must be **additive**. Add a column, add a table, add an index.
- Never drop or rename a column in the same release that stops using it.
  Deploy the code that no longer reads it, let it run, drop the column in a
  later release. Two steps, and both are individually reversible.
- If you break that rule, the previous release will crash against the new
  schema and your rollback is a restore from backup instead of a symlink.

Which raises: **take backups.** `pg_dump` on a schedule to S3 is twenty
minutes of work, and the moment you want it, you want it very much.

---

## Running migrations

Production uses `prisma migrate deploy`. Never `migrate dev`.

| | `migrate dev` | `migrate deploy` |
|---|---|---|
| Generates new migration SQL | yes | no |
| Applies pending migrations | yes | yes |
| May **reset the database** | yes, when history diverges | never |
| Intended for | your laptop | production |

`migrate dev` offering to drop and recreate the database is correct
behaviour on a laptop and catastrophic on a host with users' data. `make
db-migrate` runs `migrate dev` and is a local target only.

```bash
cd /opt/cloud-agent/releases/$RELEASE
sudo -u cloud-agent --preserve-env=DATABASE_URL npx prisma migrate deploy
```

Run it **before** moving the `current` symlink, so the schema is ready when
the new code starts. That ordering is only safe because migrations are
additive — the old code, still running at that moment, must tolerate the new
schema. That is the same constraint as the rollback rule above, which is not
a coincidence: it is the same constraint.

---

## Watching logs

Everything the services write to stdout and stderr goes to the systemd
journal. The app logs structured JSON through `pino`, so `jq` is the second
half of every one of these commands.

```bash
# Follow the API live
journalctl -u cloud-agent -f

# Both units interleaved, which is what you want when tracing one run
journalctl -u cloud-agent -u cloud-agent-worker -f

# Since the last boot, or the last hour
journalctl -u cloud-agent -b
journalctl -u cloud-agent --since '1 hour ago'

# Errors only, pretty-printed (pino: level 50 = error, 40 = warn)
journalctl -u cloud-agent -o cat | jq -c 'select(.level >= 50)'

# Everything about one run
journalctl -u cloud-agent -u cloud-agent-worker -o cat \
  | jq -c 'select(.runId == "clx...")'

# Why did it fail to start / why does it keep restarting
systemctl status cloud-agent --no-pager -l
journalctl -u cloud-agent -p err --since today
```

`-o cat` prints only the message payload, stripping the journal's own
timestamp and unit prefix, which is what makes the output valid JSON for
`jq`. Without it every line has a prefix and `jq` fails on all of them.

Docker's own containers:

```bash
docker compose logs -f postgres redis
docker logs -f <sandbox-container-id>
```

Disk is the thing to watch on a single host. `bootstrap.sh` caps all three
log sources (journal at 1GB, logrotate for app files, Docker's json-file
driver at 50MB × 3 per container), but a stuck sandbox writing in a loop
still deserves a `df -h` before anything else when the host misbehaves.

---

## Cleaning up orphaned sandboxes

The control plane removes its own sandboxes when a run ends. The interesting
case is when the control plane dies mid-run — a crash, a deploy, an OOM
kill. Its containers keep running, holding CPU, memory, disk and a clone of
someone's repository, and nothing is left that remembers them.

The design doc names this as the expected first bug. It is the expected
first bug in every system of this shape.

```bash
# What is out there
docker ps -a --filter label=cloud-agent.managed=true

# Remove all of it, containers and their volumes
make reap
```

Every container the sandbox manager creates must carry
`cloud-agent.managed=true`. That label is the entire safety mechanism: it is
what lets cleanup be aggressive without any chance of touching Postgres,
Redis, or unrelated work on the box. A container created without it is
invisible to cleanup — which is the leak itself, not a cosmetic issue.

A deploy should reap before restarting, since any sandbox alive at that
moment belongs to a run nobody will finish. Longer term this belongs on a
timer (a `cloud-agent-reap.timer`, or a loop inside the control plane that
removes managed containers older than the maximum run lifetime) so that it
does not depend on a human noticing.

---

## What this setup does not do

Stated plainly, because the design doc lists these as explicit non-goals and
a deployment document that implies more than it delivers is worse than no
document.

**No autoscaling.** One host, fixed size. Sandbox capacity is bounded by
that host's CPU and RAM, and when it is saturated, runs queue in BullMQ and
wait. There is no mechanism that notices load and adds capacity. The knob is
`t3.medium` → `t3.large` and a reboot.

**No multi-host.** Nothing here coordinates across machines. The control
plane talks to *its own* local Docker daemon, so a second host would not
share work — it would be a second, separate installation. Spreading runs
across hosts means a scheduler that chooses a host, container creation over
a remote Docker API or an orchestrator, and shared Postgres and Redis. That
is a different architecture, not a bigger version of this one.

**A single point of failure, at every layer.** One EC2 instance: if it dies,
everything is down. One Postgres container on one EBS volume with no replica
and (until you add it) no backup. One Redis holding the queue. One `docker0`
bridge. Not "resilient with a caveat" — a single host, which is the correct
scope for a project whose budget is four weeks of evenings and whose point is
the sandbox layer.

**No zero-downtime deploys.** `systemctl restart` drops in-flight HTTP
connections and whatever the worker was doing. The symlink swap is atomic;
the restart is not.

**No HA for the queue.** A Redis container restart loses whatever BullMQ had
in flight. Jobs are retried from the Run row in Postgres, which is the
durable record, but a run interrupted mid-execution needs restarting by
hand.

**No managed TLS, WAF, or DDoS protection** beyond what the security group
provides. There is no load balancer in front; ALB + ACM is a straightforward
later addition and brings managed certificates with it.

**No centralised logging or metrics.** Logs are on the host, in the journal,
capped at 1GB. If the host is lost, so are they. CloudWatch Logs is the
obvious next step and is a prerequisite for the week-6 stretch in the design
doc, which is about agents reading observability data.

**No secret rotation.** Secrets are a file on a host. Rotating means editing
the file and restarting. There is no audit trail of who read what.

Every one of these is a deliberate trade, taken to spend the available time
on the sandbox layer instead. Knowing precisely which ones you made — and
being able to say what each would cost to fix — is worth more than having
fixed them.
