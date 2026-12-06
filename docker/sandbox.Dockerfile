# The sandbox image: one agent run lives inside a container built from this.
#
# Design rules for this image:
#   1. Non-root. The agent is driving an LLM's output; it must not be uid 0.
#   2. No Docker socket, no host mounts, nothing that reaches back out.
#   3. Small but complete enough that the agent loop never needs apt-get at
#      run time: a run with network policy "none" must still be able to work.
#   4. /workspace exists in the IMAGE with the right ownership. Docker seeds a
#      fresh named volume from the image's directory, including its mode and
#      owner, so pre-creating it here is what makes the mounted working volume
#      writable by a non-root user without a chown at run time.
#
# Keep this file and SANDBOX_DOCKERFILE in src/sandbox/image.ts identical.
# image.ts embeds the text so the control plane can build the image from a
# deployed dist/ bundle that does not ship the repo. There is a unit test that
# holds the two copies together.

FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

# ripgrep is here because the agent's search tool is built on it; git because
# the run clones, commits and pushes; ca-certificates because everything TLS
# fails confusingly without it. coreutils supplies `timeout`, which is how a
# per-command deadline is enforced on the container side of exec().
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      coreutils \
      curl \
      git \
      less \
      openssh-client \
      procps \
      ripgrep \
 && rm -rf /var/lib/apt/lists/*

# node:20-bookworm-slim already ships a `node` user at uid 1000. A dedicated
# uid avoids any collision with a host-side 1000 when a bind mount is used in
# development, and makes the ownership obvious in `ps` and in `ls -l`.
ARG SANDBOX_UID=10001
ARG SANDBOX_GID=10001
ARG SANDBOX_USER=agent

RUN groupadd --gid "${SANDBOX_GID}" "${SANDBOX_USER}" \
 && useradd --uid "${SANDBOX_UID}" --gid "${SANDBOX_GID}" \
            --create-home --shell /bin/bash "${SANDBOX_USER}"

# See rule 4 above.
RUN mkdir -p /workspace \
 && chown "${SANDBOX_UID}:${SANDBOX_GID}" /workspace

ENV HOME=/home/agent \
    npm_config_cache=/home/agent/.npm \
    GIT_TERMINAL_PROMPT=0

USER ${SANDBOX_USER}
WORKDIR /workspace

# PID 1 does nothing and never exits. The container is a long-lived shell the
# control plane runs `docker exec` against; it is not a one-shot job. The
# lifetime and idle deadlines live in the control plane (and in the reaper),
# deliberately, so that a sandbox is killed even when the control plane is the
# thing that crashed.
#
# HostConfig.Init=true is set by the provider, so PID 1 is docker-init and
# orphaned processes from killed execs get reaped instead of piling up.
CMD ["sleep", "infinity"]
