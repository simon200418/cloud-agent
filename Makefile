# The everyday commands.
#
# Why a Makefile and not more npm scripts: half of what you do on this
# project is not npm. It is Docker, Compose, Prisma and container cleanup.
# `make` is the one entrypoint that covers all of it, it is already on every
# Unix machine, and `make <tab><tab>` is a usable menu. npm scripts stay in
# package.json for the things that genuinely are npm; the Makefile calls
# them rather than duplicating them, so there is exactly one definition of
# "how do you build this".
#
# Make trivia that bites newcomers:
#  - Recipe lines MUST start with a literal TAB. Spaces give you the famous
#    "missing separator" error.
#  - Each recipe line runs in its own shell. `cd foo` on one line does not
#    affect the next. Chain with && when you need one shell.
#  - A target whose name matches a real file is considered up to date and
#    silently skipped. Everything here is a command, not a file, hence
#    .PHONY at the bottom.

# Fail loudly instead of continuing past a broken pipe stage.
SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c

# `make` with no arguments should explain itself, never do something.
.DEFAULT_GOAL := help

# ?= means "unless already set in the environment", so CI or a one-off can
# override without editing this file: `SANDBOX_IMAGE=foo:test make sandbox-image`
SANDBOX_IMAGE   ?= cloud-agent-sandbox:latest
APP_IMAGE       ?= cloud-agent:latest
COMPOSE         ?= docker compose

# The label every container the control plane creates must carry. The reaper
# below finds orphans by this and nothing else, so it can never touch a
# container this project did not create.
MANAGED_LABEL   ?= cloud-agent.managed=true

# --- local services --------------------------------------------------------

up: ## Start Postgres and Redis, wait until they are actually ready
	$(COMPOSE) up -d --wait
	@echo "postgres :5432 and redis :6379 are up on 127.0.0.1 only"

# --wait is doing real work here. Without it, `up -d` returns as soon as the
# containers are created, and the very next command (a migration, usually)
# races Postgres' startup and fails. With it, Compose blocks until the
# healthchecks in docker-compose.yml report healthy. That is the payoff for
# writing those healthchecks.

down: ## Stop the local services, KEEPING their data volumes
	$(COMPOSE) down

# Note what `down` does not do: it does not pass -v, so the named volumes
# survive. Destroying your development database should take a deliberate,
# differently-spelled command. That is `make nuke`.

nuke: ## Stop services AND delete all local data (destructive, no undo)
	$(COMPOSE) down -v
	@echo "local postgres and redis volumes deleted"

logs: ## Tail the local service logs
	$(COMPOSE) logs -f --tail=100

# --- database --------------------------------------------------------------

db-migrate: ## Create/apply a migration against the local dev database
	npx prisma migrate dev

# `migrate dev` is the development command: it diffs schema.prisma against
# the database, writes a new SQL migration file, applies it, and regenerates
# the client. It will offer to reset the database when history diverges.
#
# It must NEVER run against production. The production command is
# `prisma migrate deploy`, which only applies migrations that already exist
# and never resets anything. See deploy/README.md.

db-studio: ## Open Prisma Studio, a browser GUI over the dev database
	npx prisma studio

db-generate: ## Regenerate the Prisma client after editing schema.prisma
	npx prisma generate

# --- running the app locally -----------------------------------------------

dev: ## Run the API with hot reload (expects `make up` first)
	npm run dev

worker: ## Run the BullMQ worker (second terminal, alongside `make dev`)
	npm run worker

# The API and the worker are separate processes on purpose: a run that wedges
# the worker must not take the HTTP API down with it. Running them in two
# terminals locally keeps that boundary visible rather than theoretical.
#
# Both run on the host, not in Docker. The control plane talks to the Docker
# daemon to create sandboxes, and the simplest correct way for it to do that
# is to be a normal host process with access to the socket — same shape as
# the production systemd unit.

# --- build / verify --------------------------------------------------------

build: ## Compile TypeScript to dist/
	npm run build

typecheck: ## Type-check everything, including tests, without emitting
	npm run typecheck

test: ## Run the test suite
	npm test

check: typecheck test ## Everything CI would run

image: ## Build the control-plane image (API + worker)
	docker build -t $(APP_IMAGE) .

# --- sandbox images --------------------------------------------------------

sandbox-image: ## Build the image that agent runs execute inside
	docker build -f docker/sandbox.Dockerfile -t $(SANDBOX_IMAGE) docker/
	@echo "built $(SANDBOX_IMAGE)"

# The build context is docker/, not `.`. The sandbox Dockerfile copies
# nothing from the repository — it installs packages and creates a user — so
# giving it the whole repo as context would upload the project for no reason
# and, worse, make it possible for a future edit to accidentally COPY
# application source or a stray .env into the image agents run inside.
# A narrow context makes that mistake impossible rather than unlikely.
#
# This must be built before the first run, and rebuilt whenever
# docker/sandbox.Dockerfile changes. The control plane does not build it on
# demand; a run against a missing image fails fast, which is the right
# behaviour.

# --- cleanup ---------------------------------------------------------------

reap: ## Force-remove orphaned sandbox containers left by crashes
	@ids=$$(docker ps -aq --filter "label=$(MANAGED_LABEL)"); \
	if [ -z "$$ids" ]; then \
		echo "no managed sandbox containers"; \
	else \
		echo "$$ids" | xargs docker rm --force --volumes; \
		echo "reaped the above"; \
	fi

# Why this target exists at all:
#
# The control plane kills its own sandboxes when a run ends. The interesting
# case is when the control plane itself dies — a crash, a deploy, a `kill -9`
# mid-run. The containers it created keep running, holding CPU, memory and a
# clone of someone's repository, and nothing is left that remembers to stop
# them. The design doc calls orphaned containers the expected first bug; this
# is the manual escape hatch for it, and the model for the automatic reaper
# that runs inside the control plane.
#
# Mechanics worth knowing:
#  - `-a` includes stopped containers. A stopped container still occupies
#    disk and still holds its name, which blocks a later run from reusing it.
#  - The label filter is the entire safety mechanism. It is what guarantees
#    this never removes Postgres, Redis, or someone's unrelated work. Every
#    container the sandbox manager creates must set this label, or it becomes
#    invisible to cleanup — which is the leak, not the fix.
#  - `--volumes` removes the anonymous working volume attached to each
#    sandbox. Without it the containers go and the disk usage stays, which is
#    a slower and much more confusing way to fill a host.
#  - `$$` is an escaped `$`: Make expands single-$ itself, and the shell
#    needs to see the variable.

prune: ## Reclaim Docker disk space (images, build cache, stopped containers)
	docker system prune -f
	@echo "note: this does NOT delete named volumes; use 'make nuke' for those"

# --- meta ------------------------------------------------------------------

help: ## Show this help
	@grep -hE '^[a-z-]+:.*?## ' $(MAKEFILE_LIST) \
	  | awk 'BEGIN{FS=":.*?## "}{printf "  \033[1m%-16s\033[0m %s\n", $$1, $$2}'

# .PHONY tells Make "these names are commands, not files". Without it, if a
# file or directory called `build` or `test` ever appears in the repo root,
# Make compares timestamps, decides the target is up to date and does
# nothing — while reporting success. That failure mode is quiet and takes an
# embarrassingly long time to spot. Every target above is listed.
.PHONY: up down nuke logs \
        db-migrate db-studio db-generate \
        dev worker \
        build typecheck test check image \
        sandbox-image reap prune help
