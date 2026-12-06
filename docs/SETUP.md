# Setup

From `git clone` to an agent opening a pull request. Expect 30 to 45
minutes the first time, most of it in step 4 (the GitHub App) and step 6
(the first image build).

---

## 1. Prerequisites

| Tool | Version | Check | Notes |
|---|---|---|---|
| Node.js | 20.11 or newer (22 LTS works) | `node --version` | Node 18 fails: the code uses ESM, `node --test` and the native fetch stack as they exist in 20+ |
| npm | 10+ | `npm --version` | Ships with Node 20 |
| Docker Engine | 24+ with Compose v2 | `docker --version && docker compose version` | Docker Desktop on macOS and Windows, or Docker Engine on Linux |
| Postgres | 16 | provided by Compose | You do not need it installed on the host |
| Redis | 7 | provided by Compose | Same |
| git | 2.30+ | `git --version` | |
| make | any | `make --version` | Preinstalled on macOS (Xcode CLI tools) and most Linux |

Also needed:

- An **Anthropic API key** from https://console.anthropic.com/settings/keys.
- A **GitHub account** and a repository you do not mind the agent pushing
  branches to.

Disk: the sandbox image is roughly 400 MB, the Postgres and Redis images
another 200 MB, and `node_modules` about 300 MB.

On Linux, add yourself to the `docker` group so the control plane can reach
the daemon socket without `sudo`:

```bash
sudo usermod -aG docker "$USER"
newgrp docker    # or log out and back in
docker ps        # must work without sudo
```

---

## 2. Clone and install

```bash
git clone <your-fork-or-this-repo> cloud-agent
cd cloud-agent
npm install
```

`make` with no arguments lists every command in this document.

---

## 3. Create your .env

```bash
cp .env.example .env
```

Open it. The datastore, port and sandbox values are already correct for a
local run. Three are not filled in: the two GitHub values and
`ANTHROPIC_API_KEY`. Fill in the Anthropic key now:

```
ANTHROPIC_API_KEY=sk-ant-...
```

---

## 4. Register the GitHub App

Follow **[docs/GITHUB_APP.md](GITHUB_APP.md)** end to end. It is a numbered
walkthrough and it is the longest part of setup.

You come back with `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY` and
`GITHUB_WEBHOOK_SECRET` in `.env`, and an **installation ID** written down.

---

## 5. Start Postgres and Redis

```bash
make up
```

That is `docker compose up -d --wait`. The `--wait` matters: it blocks until
both healthchecks pass, so the migration in the next step does not race
Postgres' first boot.

Both ports are published on `127.0.0.1` only, never `0.0.0.0`. The reasoning
is in the comments in `docker-compose.yml` and it is not paranoia: an
exposed Redis with no password is a remote shell.

Verify:

```bash
docker compose ps
# both services should read (healthy)

docker exec cloud-agent-postgres pg_isready -U cloudagent -d cloudagent
# /var/run/postgresql:5432 - accepting connections

docker exec cloud-agent-redis redis-cli ping
# PONG
```

`make logs` tails both. `make down` stops them and keeps the data.
`make nuke` deletes the data too.

---

## 6. Create the database schema

```bash
make db-migrate       # npx prisma migrate dev
```

On a fresh clone there are no migration files yet, so Prisma diffs
`prisma/schema.prisma` against the empty database, asks you to name the
migration (`init` is fine), writes the SQL to `prisma/migrations/`, applies
it, and regenerates the Prisma client.

Confirm the tables exist:

```bash
docker exec cloud-agent-postgres psql -U cloudagent -d cloudagent -c '\dt'
# User, Installation, Run, Sandbox, LogLine, _prisma_migrations
```

`make db-studio` opens a browser GUI over the same database. You will want
it in step 9.

Production uses `prisma migrate deploy`, which only applies existing
migrations and never resets. `migrate dev` must never point at production.

---

## 7. Build the sandbox image

```bash
make sandbox-image
```

This builds `docker/sandbox.Dockerfile` and tags it
`cloud-agent-sandbox:latest`, which is what `SANDBOX_IMAGE` in `.env` names.
Five minutes on a cold Docker cache, seconds afterwards.

The control plane does **not** build this on demand. A run against a missing
image fails immediately, which is the behaviour you want. Rebuild whenever
`docker/sandbox.Dockerfile` changes.

Check it:

```bash
docker image inspect cloud-agent-sandbox:latest --format '{{.Id}} {{.Config.User}}'
# <sha256:...> agent
```

The user must be `agent`, not root. The agent is executing a language
model's output; it does not get uid 0.

> **One name, one place.** `CONFIG_DEFAULTS.SANDBOX_IMAGE` in `src/config.ts`
> is the authoritative image name. `DEFAULT_SANDBOX_IMAGE` in
> `src/sandbox/image.ts` and `defaultPipelineConfig()` in
> `src/worker/pipeline.ts` both import it rather than restating it, and the
> Makefile's `SANDBOX_IMAGE ?=` tag matches it. `SANDBOX_IMAGE` in `.env`
> overrides it at runtime. If you change the name, change it in `src/config.ts`
> and in the Makefile, and nowhere else.

---

## 8. Start the API and the worker

Two processes, two terminals. This split is deliberate: a run that wedges
the worker must not take the HTTP API down with it.

Terminal 1:

```bash
make dev      # npm run dev, the Express API and socket.io, hot reloading
```

Terminal 2:

```bash
make worker   # npm run worker, the BullMQ consumer
```

Terminal 3, if you are doing the GitHub App step and need webhooks:

```bash
cloudflared tunnel --url http://localhost:3000
```

Both processes read `.env` and both fail loudly at startup on a missing or
malformed variable rather than at the first request an hour later.

API is up when this answers:

```bash
curl -s localhost:3000/health
# {"ok":true,...}
```

---

## 9. Seed a user and an installation

The API authenticates with a development placeholder: the bearer token *is*
the user id, checked against an allowlist
(`createDevAuthenticator` in `src/server/app.ts`). There is no sign-up flow.
So you need one `User` row, and its id becomes your token.

You also need an `Installation` row. `POST /api/github/webhook` creates it from
the `installation.created` event when GitHub can reach your tunnel — but only
when `DEV_USER_IDS` names exactly one user, since `Installation.userId` is a
required foreign key and nothing yet maps a GitHub account to one of our users.
With zero or several dev users the webhook refreshes an existing row and
creates nothing. If no row appeared (no tunnel, several dev users, or you
skipped the webhook), insert both rows by hand:

```bash
docker exec -i cloud-agent-postgres psql -U cloudagent -d cloudagent <<'SQL'
INSERT INTO "User" (id, email, name, "createdAt")
VALUES ('dev-user', 'dev@example.com', 'Dev', now())
ON CONFLICT (id) DO NOTHING;

-- githubId is the installation ID from GITHUB_APP.md step 12.
-- accountLogin is your GitHub username or org.
INSERT INTO "Installation" (id, "githubId", "accountLogin", "createdAt", "userId")
VALUES ('dev-install', 48219371, 'your-github-username', now(), 'dev-user')
ON CONFLICT ("githubId") DO NOTHING;
SQL
```

Replace `48219371` with your own installation ID and
`your-github-username` with your account. `make db-studio` does the same
thing in a browser if you prefer.

Whatever user id you choose must be in the allowlist the entrypoint passes to
`createDevAuthenticator`. If `dev-user` is rejected with 401, check how the
process builds that list and use an id it accepts.

---

## 10. Smoke test: an agent opening a real pull request

```bash
curl -i -X POST localhost:3000/api/runs \
  -H 'authorization: Bearer dev-user' \
  -H 'content-type: application/json' \
  -d '{
    "installationId": 48219371,
    "repoFullName": "your-github-username/your-test-repo",
    "baseBranch": "main",
    "task": "Add a file called HELLO.md containing one sentence describing this repository."
  }'
```

`installationId` is the GitHub installation ID (a number), not the
`Installation.id` string from the database.

A 201 comes back with the run, including its `id`. Watch it:

```bash
RUN=<the id from the response>

# status
curl -s localhost:3000/api/runs/$RUN -H 'authorization: Bearer dev-user'

# log history
curl -s "localhost:3000/api/runs/$RUN/logs?limit=500" -H 'authorization: Bearer dev-user'
```

The worker terminal narrates the same thing live. Open `web/index.html` for
the browser view, which subscribes to the socket.io stream instead of
polling.

Expected progression, each stage logged:

```
queued -> starting -> cloning -> running -> verifying -> pushing -> succeeded
```

While that happens you can watch the sandbox exist:

```bash
docker ps --filter label=cloud-agent.managed=true
```

On success the run carries a `pullRequestUrl`. Open it. There is the pull
request, authored by `your-app-name[bot]`, on a branch named after the run.

Cancel a run that is going nowhere:

```bash
curl -X POST localhost:3000/api/runs/$RUN/cancel -H 'authorization: Bearer dev-user'
```

---

## 11. Verify the code itself

```bash
make check     # typecheck + tests, what CI runs
make test
make typecheck
```

---

## Troubleshooting

### Docker daemon not running

```
Cannot connect to the Docker daemon at unix:///var/run/docker.sock.
Is the docker daemon running?
```

Also seen as `error during connect` on macOS and Windows.

- **macOS / Windows:** start Docker Desktop and wait for the whale icon to
  stop animating. `docker info` succeeding is the real signal, not the icon.
- **Linux:** `sudo systemctl start docker`, and `sudo systemctl enable
  docker` so it survives a reboot.
- **Permission denied on the socket**, as a non-root Linux user: you are not
  in the `docker` group. See the prerequisites. `newgrp docker` applies it to
  the current shell without a logout.
- This failure hits the control plane too, not just `make up`. The worker
  needs the daemon socket to create sandboxes, so every run fails at
  `starting` until the daemon is back.

### Postgres connection refused

```
Can't reach database server at `127.0.0.1:5432`
ECONNREFUSED 127.0.0.1:5432
```

Work down this list:

1. `docker compose ps`: is `cloud-agent-postgres` running and `(healthy)`?
   If it is starting, wait; initdb takes a few seconds on first boot. That is
   what the `start_period` in the healthcheck is for.
2. `make logs`: a container that keeps restarting usually has a corrupted
   data volume from an interrupted first boot. `make nuke && make up`
   rebuilds it from scratch, losing local data.
3. Port collision: `lsof -nP -iTCP:5432 -sTCP:LISTEN`. A Homebrew or system
   Postgres already on 5432 makes Compose fail to publish. Stop it
   (`brew services stop postgresql@16`), or change the host port in
   `docker-compose.yml` and the port in `DATABASE_URL` to match.
4. Credentials: `DATABASE_URL` must match the `POSTGRES_USER`,
   `POSTGRES_PASSWORD` and `POSTGRES_DB` in `docker-compose.yml`. All three
   are `cloudagent` by default. A mismatch gives
   `password authentication failed`, not connection refused.
5. Host: use `127.0.0.1`, not `localhost`. On some systems `localhost`
   resolves to `::1` first, and the port is published on IPv4 loopback only.

### Redis connection refused

```
connect ECONNREFUSED 127.0.0.1:6379
MaxRetriesPerRequestError: Reached the max retries per request limit
```

1. `docker exec cloud-agent-redis redis-cli ping` must answer `PONG`.
2. Port collision again: `lsof -nP -iTCP:6379 -sTCP:LISTEN`. A local
   `redis-server` from Homebrew is the usual culprit.
3. `REDIS_URL` format is `redis://127.0.0.1:6379`, no trailing slash, no
   database index needed.
4. Symptom split that saves time: if the **API** accepts a run but the
   **worker** never picks it up, the API has Redis and the worker does not,
   or they are pointed at different Redis instances. Compare `REDIS_URL` as
   each process sees it.
5. ioredis retries forever by design, so a wrong URL looks like a hang
   rather than a crash. Check the logs for the retry message.

### GitHub App permission errors

| Symptom | Cause | Fix |
|---|---|---|
| `Missing required environment variable GITHUB_APP_ID` | `.env` not loaded, or the variable is blank | Start from the repository root; check the file is named `.env` |
| `GITHUB_APP_ID must be the numeric App ID` | Client ID or installation ID pasted instead | App ID is on the App's General page |
| `GITHUB_PRIVATE_KEY must be the PEM contents` / `DECODER routines::unsupported` | The `\n` conversion is wrong | GITHUB_APP.md step 10, including the verification snippet |
| `Could not mint an installation token` | Wrong installation ID, App uninstalled, or App ID and key from different Apps | Re-check the ID at `github.com/settings/installations` |
| 401 on every webhook delivery | `GITHUB_WEBHOOK_SECRET` differs from the App's secret | Set a new secret in both places; GitHub will not show you the old one |
| 403 on clone or push | Repo not in the installation, or **Contents** is not Read and write | Reconfigure the installation; fix the permission |
| 403 on PR creation after a good push | **Pull requests** is not Read and write, or a permission upgrade is unapproved | Accept the pending upgrade at `github.com/settings/installations/<ID>` |
| 422 `No commits between ...` | The agent changed nothing | Not an auth problem. Check the agent logs for the run |

Full detail in [docs/GITHUB_APP.md](GITHUB_APP.md).

### Orphaned sandbox containers after a crash

The expected first bug of this project, and named as such in the design doc.
The control plane disposes its own sandboxes on every exit path. The case it
cannot cover by itself is when the control plane is what died: `kill -9` on
the worker, a deploy mid-run, a laptop sleeping. The containers survive,
holding CPU, memory, disk and a clone of someone's repository, and nothing
left running remembers them.

Find them:

```bash
docker ps -a --filter label=cloud-agent.managed=true
```

Remove them:

```bash
make reap
```

That is `docker rm --force --volumes` over exactly that label set. Three
details are load-bearing:

- `-a` includes **stopped** containers. A stopped container still holds disk
  and still holds its name, which blocks a later run from reusing it.
- The label filter is the whole safety mechanism. It is why this cannot touch
  your Postgres, your Redis or anyone's unrelated work. A sandbox container
  created without `cloud-agent.managed=true` is invisible to cleanup, which
  is the leak, not the fix.
- `--volumes` removes the anonymous working volume on each sandbox. Without
  it the containers go and the disk usage stays, which fills a host slowly
  and confusingly.

The worker also calls `reapOrphans()` on boot, so restarting it clears
orphans whose runs are no longer active. `make reap` is the manual escape
hatch for when you cannot or do not want to restart.

Disk still full afterwards:

```bash
docker system df      # where the space actually went
make prune            # images, build cache, stopped containers
```

`make prune` does not delete named volumes, so your database survives it.

### Other things that bite

- **`EADDRINUSE :::3000`**: something else holds the port. `lsof -nP
  -iTCP:3000 -sTCP:LISTEN`, or change `PORT` in `.env` (and your tunnel
  target, and the App's webhook URL).
- **`Cannot find module '@prisma/client'` or a stale client after editing
  the schema**: run `make db-generate`.
- **401 on every API call**: the bearer token is a user id that is not in
  the dev authenticator's allowlist. See step 9.
- **Run sits at `queued` forever**: the worker is not running, or it is on a
  different Redis. Start it with `make worker`.
- **Run fails immediately at `starting` with "No such image"**: build it
  (`make sandbox-image`) or resolve the image-name mismatch noted in step 7.
- **Run dies at exactly 45 minutes, or 10 minutes idle**: it hit
  `SANDBOX_MAX_LIFETIME_SEC` or `SANDBOX_IDLE_TIMEOUT_SEC`. Both are caps you
  can raise in `.env`, and both exist so a wedged run cannot bill forever.
- **Exit code 137 inside the sandbox**: the kernel OOM killer, at
  `SANDBOX_MEMORY_MB`. A large `npm install` is the usual trigger.
- **The agent cannot reach the network mid-run**: correct and deliberate.
  The network is locked down for the agent phase; see
  [docs/ARCHITECTURE.md](ARCHITECTURE.md). Dependency installation happens
  before the lockdown for exactly this reason.
