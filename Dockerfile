# The control-plane image: the Express API and the BullMQ worker.
#
# One image, two processes. The API and the worker share all their code
# (Prisma client, queue definitions, log bus, GitHub client) and differ only
# in entrypoint, so building two images would mean maintaining two copies of
# the same thing. The default CMD runs the API; the worker overrides it.
#
# READ deploy/README.md BEFORE RUNNING THIS IN PRODUCTION.
# The control plane needs the Docker socket to spawn sandbox containers, and
# mounting the Docker socket into a container is equivalent to giving that
# container root on the host. The recommendation there is to run the control
# plane directly on the host under systemd and use this image for local
# parity, CI, and anything that does not touch the socket. This file exists;
# it is not automatically the right way to deploy.

# ---------------------------------------------------------------------------
# Base image choice: node:20-slim (Debian bookworm), not alpine.
# ---------------------------------------------------------------------------
# Alpine is smaller (~50MB vs ~200MB) and that is its whole argument. Against
# it: Alpine uses musl libc instead of glibc. Prisma ships a precompiled
# query engine binary per platform, and musl needs a different build target
# (linux-musl-openssl-3.0.x) which must be declared in schema.prisma or
# `prisma generate` silently produces a client that fails at first query.
# The same musl/glibc split bites any native addon — and this project has
# dockerode and ssh/git tooling in its dependency tree.
#
# The project owner is here to learn infrastructure, not to debug libc
# differences. 150MB on a single EC2 host costs nothing. glibc it is.
#
# The tag is pinned to a minor line rather than `node:20`, so a rebuild in
# three months produces something close to what was tested. Pin to a digest
# if you ever need bit-identical rebuilds.
ARG NODE_VERSION=20.18-slim

# ---------------------------------------------------------------------------
# Stage 1: deps — production dependencies only.
# ---------------------------------------------------------------------------
# Resolved in its own stage so the final image can copy a node_modules that
# never contained typescript, tsx, or the Prisma CLI. `npm prune` after the
# fact leaves behind more than people expect; a clean install is honest.
FROM node:${NODE_VERSION} AS deps
WORKDIR /app

# Copy only the manifests first. This is the single most valuable layer-cache
# trick in Node images: Docker caches a layer by the checksum of its inputs,
# so as long as package.json and package-lock.json are unchanged, the
# expensive `npm ci` layer is reused even when every source file changed.
# Copying the source first would invalidate it on every edit.
COPY package.json package-lock.json ./

# `npm ci`, not `npm install`:
#   - it installs exactly the lockfile, and errors if the lockfile and
#     package.json disagree, instead of quietly resolving new versions;
#   - it wipes node_modules first, so the result cannot depend on what was
#     there before. Reproducible builds need both of those properties.
# --omit=dev leaves out devDependencies.
# --ignore-scripts blocks postinstall hooks from every transitive dependency,
#   which is where supply-chain attacks land. Prisma's own generate step is
#   run explicitly in the build stage below, so nothing legitimate is lost.
RUN npm ci --omit=dev --ignore-scripts

# ---------------------------------------------------------------------------
# Stage 2: build — full dependencies, TypeScript compile, Prisma generate.
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# Schema before source: it changes less often than src/, so a source-only
# edit reuses the `prisma generate` layer.
COPY prisma ./prisma

# `prisma generate` is a code generator, not a database operation. It reads
# schema.prisma and writes a typed client into node_modules/.prisma/client.
# It touches no database and needs no DATABASE_URL, which is exactly why it
# belongs in the build and not at container start: a build must never depend
# on a running service.
#
# It must run BEFORE `tsc`, because src/ imports types that do not exist
# until it has run. If the build fails with "@prisma/client did not
# initialize yet", this line is what is missing.
RUN npx prisma generate

COPY tsconfig.json ./
COPY src ./src

# tsc emits dist/. tsconfig has rootDir: src and outDir: dist, so entrypoints
# land at dist/index.js and dist/worker/index.js.
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 3: runtime — what actually ships.
# ---------------------------------------------------------------------------
# Nothing from stages 1 and 2 is in this image except the files explicitly
# copied below. No compiler, no test files, no npm cache, no source .ts. That
# is the point of a multi-stage build: the build toolchain is an input, not a
# deliverable. A smaller attack surface is a side effect of a smaller image.
FROM node:${NODE_VERSION} AS runtime

# NODE_ENV=production is not decoration. Express skips view caching
# diagnostics, many libraries drop development-only checks, and — the one
# that actually bites — `npm` and some tooling change behaviour based on it.
ENV NODE_ENV=production

# Where the app writes anything transient. Declared as an env var so the
# application never has to hardcode a path, and so a volume can be mounted
# over it without code changes.
ENV APP_HOME=/app
WORKDIR /app

# ---------------------------------------------------------------------------
# Non-root.
# ---------------------------------------------------------------------------
# A container process running as uid 0 is root inside the container, and
# with a few well-known misconfigurations (a writable bind mount, a kernel
# escape, CAP_SYS_ADMIN) that becomes root on the host. There is no reason
# for this process to be root: it binds a port above 1024, reads its config
# from the environment, and writes nothing outside /app.
#
# The node images already ship a `node` user at uid 1000. Reusing it is less
# code than creating one and avoids uid drift between images.
#
# Ownership matters: files copied with --chown=node:node are readable by the
# runtime user. Copy as root and then switch user, and the app can read but
# never write — usually fine, occasionally the cause of a baffling EACCES.
COPY --from=deps  --chown=node:node /app/node_modules ./node_modules

# The generated Prisma client is NOT in the production dependency tree — it
# is generated into node_modules by the build stage, and the deps stage never
# ran the generator. Copying these two directories over the production
# node_modules is what makes `new PrismaClient()` work at runtime.
#
# This is the step people miss. The symptom is a container that starts fine
# and throws "@prisma/client did not initialize yet" on the first query.
COPY --from=build --chown=node:node /app/node_modules/.prisma          ./node_modules/.prisma
COPY --from=build --chown=node:node /app/node_modules/@prisma/client   ./node_modules/@prisma/client

COPY --from=build --chown=node:node /app/dist          ./dist
COPY --from=build --chown=node:node /app/prisma        ./prisma
COPY --chown=node:node package.json ./

USER node

# Documentation only. EXPOSE publishes nothing and opens nothing; it records
# intent for humans and for `docker run -P`. The actual port comes from the
# PORT environment variable at run time.
EXPOSE 3000

# A container-level healthcheck lets Docker (and anything reading container
# status) distinguish "the process exists" from "the service answers". Node's
# built-in fetch avoids installing curl just for this.
#
# It calls /health, which the API is expected to expose. If that route moves,
# move this with it — a healthcheck pointing at a 404 marks a healthy service
# unhealthy, which is worse than having no healthcheck at all.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Default: the API.
#
# The worker is the same image with a different command:
#   docker run --init ... cloud-agent:latest node dist/worker/index.js
#
# Use `--init` (or Compose's `init: true`). Node as PID 1 does not get the
# kernel's default signal handling, so a SIGTERM with no registered handler
# is ignored and `docker stop` falls back to SIGKILL ten seconds later — in
# this app that means dropping in-flight BullMQ jobs instead of draining
# them. `--init` puts a tiny init process at PID 1 that forwards signals and
# reaps zombies properly.
#
# Exec form (a JSON array), not shell form. Shell form wraps the command in
# `/bin/sh -c`, which becomes PID 1 and does not forward signals to the child
# at all.
CMD ["node", "dist/index.js"]
