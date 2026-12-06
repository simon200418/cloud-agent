#!/usr/bin/env bash
#
# Provision a fresh Ubuntu 24.04 host to run the cloud-agent control plane.
#
#   sudo bash deploy/bootstrap.sh
#
# This script installs Docker Engine and Node 20, creates the service user,
# lays out the release directories, and configures log rotation. It does NOT
# deploy the application and does not start the service: those are separate
# steps, documented in deploy/README.md, because provisioning and releasing
# should fail independently.
#
# IDEMPOTENCE IS A REQUIREMENT, NOT A NICETY. You will run this twice. You
# will run it after it dies halfway through a slow apt mirror. Every step
# below checks for its own result first and skips rather than redoing or
# duplicating. A provisioning script that is only safe to run once is a
# script nobody dares run.
#
# This is also the honest version of "infrastructure as code" at this scale:
# a shell script you can read in ten minutes. Terraform and Ansible are the
# right answer at three hosts; at one host they are more moving parts than
# the thing they manage.

# -e   exit on any unhandled non-zero status
# -u   a reference to an unset variable is an error, not an empty string.
#      This is the one that catches `rm -rf "$PREFIX/"` when PREFIX is a typo.
# -o pipefail  a pipeline fails if ANY stage fails, not just the last. Without
#      it, `curl ... | bash` reports success when curl 404s.
set -euo pipefail

# --- settings --------------------------------------------------------------
# ${X:-default} lets any of these be overridden from the environment without
# editing the file: SERVICE_USER=agent sudo -E bash deploy/bootstrap.sh
SERVICE_USER="${SERVICE_USER:-cloud-agent}"
APP_ROOT="${APP_ROOT:-/opt/cloud-agent}"
CONFIG_DIR="${CONFIG_DIR:-/etc/cloud-agent}"
LOG_DIR="${LOG_DIR:-/var/log/cloud-agent}"
NODE_MAJOR="${NODE_MAJOR:-20}"

log()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
skip() { printf '    (already done: %s)\n' "$*"; }

# --- 0. preconditions ------------------------------------------------------
# Fail at the top with a clear message rather than three steps in with a
# confusing permission error.
if [[ "${EUID}" -ne 0 ]]; then
  echo "must run as root: sudo bash $0" >&2
  exit 1
fi

if ! grep -q 'Ubuntu' /etc/os-release 2>/dev/null; then
  echo "warning: this script targets Ubuntu 24.04; continuing anyway" >&2
fi

export DEBIAN_FRONTEND=noninteractive
# Without this, apt stops to ask about config files and service restarts and
# the script hangs forever on a host nobody is watching.

# --- 1. base packages ------------------------------------------------------
log "Installing base packages"
apt-get update -qq
apt-get install -y -qq \
  ca-certificates \
  curl \
  gnupg \
  git \
  jq \
  unzip \
  logrotate
# ca-certificates: every HTTPS fetch below depends on it.
# gnupg: verifying the Docker and NodeSource signing keys.
# jq: you will want it the first time you read a JSON log line by hand.
# apt-get install is already idempotent — an installed package is a no-op —
# so this needs no guard.

# --- 2. Docker Engine ------------------------------------------------------
# From Docker's own apt repository, not Ubuntu's `docker.io` package. The
# distro package lags by months and, more importantly, splits the components
# differently; the compose plugin in particular is a separate and often
# missing piece. This project depends on both the Engine API (dockerode
# spawns sandboxes through it) and compose, so take them from upstream.
if command -v docker >/dev/null 2>&1; then
  skip "docker $(docker --version | awk '{print $3}' | tr -d ,)"
else
  log "Installing Docker Engine"

  install -m 0755 -d /etc/apt/keyrings
  # install -d rather than mkdir -p: it sets the mode atomically, and unlike
  # mkdir -p it does not silently leave a wrong mode on an existing dir.

  curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  # -f makes curl exit non-zero on an HTTP error instead of piping an error
  # page into gpg. --yes makes gpg overwrite on a rerun instead of prompting.
  chmod a+r /etc/apt/keyrings/docker.gpg

  # signed-by pins this repository to that one key. Without it, the key is
  # trusted for every repository on the system — a real escalation path.
  cat >/etc/apt/sources.list.d/docker.list <<EOF
deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable
EOF

  apt-get update -qq
  apt-get install -y -qq \
    docker-ce docker-ce-cli containerd.io \
    docker-buildx-plugin docker-compose-plugin
fi

log "Enabling the Docker daemon at boot"
# enable --now is enable + start, and both are idempotent.
systemctl enable --now docker

# --- 3. Node 20 ------------------------------------------------------------
# System-wide Node from NodeSource, not nvm. nvm installs per-user into a
# shell profile; systemd starts services with no shell and no profile, so a
# unit file would need a hardcoded path into one user's home directory. A
# distribution package at /usr/bin/node is what ExecStart should point at.
if command -v node >/dev/null 2>&1 && [[ "$(node -v)" == v${NODE_MAJOR}.* ]]; then
  skip "node $(node -v)"
else
  log "Installing Node ${NODE_MAJOR}"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" -o /tmp/nodesource_setup.sh
  # Downloaded to a file and then run, rather than curl | bash. A pipe runs
  # whatever arrives, including a truncated script that stops mid-command.
  # This way the download either completes or fails before anything executes.
  bash /tmp/nodesource_setup.sh
  rm -f /tmp/nodesource_setup.sh
  apt-get install -y -qq nodejs
fi

# --- 4. service user -------------------------------------------------------
log "Configuring the ${SERVICE_USER} service user"
if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  skip "user ${SERVICE_USER}"
else
  # --system       : a uid below 1000, excluded from normal user listings
  # --shell nologin: this account cannot be logged into. If it is ever
  #                  compromised, there is no interactive shell waiting.
  # --home-dir     : systemd's ProtectHome=yes makes /home unreadable anyway;
  #                  the account's home is inside the app root.
  useradd --system \
          --create-home --home-dir "${APP_ROOT}/home" \
          --shell /usr/sbin/nologin \
          "${SERVICE_USER}"
fi

# ---------------------------------------------------------------------------
# THE DOCKER GROUP GRANT. Understand this before running it.
# ---------------------------------------------------------------------------
# The control plane creates sandbox containers by talking to the Docker
# daemon's unix socket. Access to that socket is gated by group ownership of
# /var/run/docker.sock, hence this membership.
#
# Being in the docker group is equivalent to being root on this host. Not
# "close to"; equivalent. Anyone with it can run:
#
#   docker run -v /:/host -it alpine chroot /host sh
#
# and they are root on the real filesystem, with no password prompt and no
# sudo log entry. Docker has always documented this.
#
# It is accepted here because creating containers IS this service's job —
# the privilege cannot be removed without removing the function — and
# because the host runs nothing else worth protecting from it. It is not
# accepted silently: see deploy/README.md for what that means for the rest
# of the design, and why the control plane runs on the host rather than
# inside a container that would have to be handed the same socket.
if id -nG "${SERVICE_USER}" | tr ' ' '\n' | grep -qx docker; then
  skip "${SERVICE_USER} is in the docker group"
else
  log "Adding ${SERVICE_USER} to the docker group (grants host root — see README)"
  usermod -aG docker "${SERVICE_USER}"
fi

# --- 5. directory layout ---------------------------------------------------
log "Creating the directory layout"
# The release layout this enables:
#
#   /opt/cloud-agent/releases/20261206T101500/   an unpacked build
#   /opt/cloud-agent/releases/20261206T093000/   the previous one
#   /opt/cloud-agent/current -> releases/20261206T101500
#   /opt/cloud-agent/shared/                     state that outlives a release
#
# A deploy unpacks into a new releases/ directory and repoints `current`.
# A rollback repoints `current` at the previous directory. Both are a symlink
# swap, which is atomic, instant, and does not depend on a build succeeding
# at the worst possible moment.
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 0755 \
  "${APP_ROOT}" \
  "${APP_ROOT}/releases" \
  "${APP_ROOT}/shared"

# Config is root-owned and group-readable by the service: the app can read
# its secrets, the service account cannot rewrite them, and no other user on
# the box can read them at all.
install -d -o root -g "${SERVICE_USER}" -m 0750 "${CONFIG_DIR}"

install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 0755 "${LOG_DIR}"

# A template so the first deploy has something to fill in. Never overwrite an
# existing one — that would destroy the live credentials on a rerun, which is
# exactly the kind of thing a non-idempotent script does.
if [[ -f "${CONFIG_DIR}/cloud-agent.env" ]]; then
  skip "${CONFIG_DIR}/cloud-agent.env exists (not touching it)"
else
  log "Writing an environment template to ${CONFIG_DIR}/cloud-agent.env"
  # EnvironmentFile parsing is NOT shell. No export, no command substitution,
  # no variable expansion. KEY=value lines, and values containing spaces need
  # quotes. Multi-line values (a PEM private key) do not work here at all —
  # keep the key in its own file and point at it with a path.
  cat >"${CONFIG_DIR}/cloud-agent.env" <<'EOF'
# cloud-agent production environment. Fill these in; do not commit this file.
# Parsed by systemd's EnvironmentFile: plain KEY=value, no shell syntax.
#
# Every name below is read and validated by src/config.ts. That file is the
# authority; it fails fast at boot with a per-variable message rather than
# letting a missing value surface as a confusing error on first use.

NODE_ENV=production
PORT=3000
LOG_LEVEL=info

# Postgres and Redis. Local services on this same host, reached over
# loopback, so these never cross a network.
DATABASE_URL=postgresql://cloudagent:CHANGE_ME@127.0.0.1:5432/cloudagent
REDIS_URL=redis://127.0.0.1:6379

# GitHub App.
GITHUB_APP_ID=
GITHUB_WEBHOOK_SECRET=
# EnvironmentFile cannot hold a multi-line value, so the PEM goes on ONE
# line with literal backslash-n between lines; config.ts normalizes those
# back to real newlines. Produce it with:
#   awk 'BEGIN{ORS="\\n"}1' app.private-key.pem
GITHUB_PRIVATE_KEY=

# Model provider for the agent loop (@ai-sdk/anthropic).
ANTHROPIC_API_KEY=

# Sandbox layer. "docker" is the owned implementation; "e2b" is the week-1
# managed provider kept behind the same interface.
SANDBOX_PROVIDER=docker
# The image runs execute inside: `make sandbox-image` builds it.
SANDBOX_IMAGE=cloud-agent-sandbox:latest
# Per-sandbox resource ceiling. These bound ONE run; the host has to fit
# however many run concurrently, plus Postgres, Redis and the control plane.
SANDBOX_CPUS=2
SANDBOX_MEMORY_MB=2048
# Two independent deadlines: a wall-clock cap on any run, and an idle cap
# for a run that stops producing output. Both exist because an agent loop
# can fail by hanging as easily as by crashing.
SANDBOX_MAX_LIFETIME_SEC=3600
SANDBOX_IDLE_TIMEOUT_SEC=300
EOF
  chown root:"${SERVICE_USER}" "${CONFIG_DIR}/cloud-agent.env"
  chmod 0640 "${CONFIG_DIR}/cloud-agent.env"
fi

# --- 6. log rotation -------------------------------------------------------
# Two separate log stories on this host, and both need a bound.
#
# (a) The journal. The service logs to stdout and systemd captures it. An
#     unbounded journal is one of the top two ways a small EC2 host fills its
#     disk, and a full disk stops Postgres writing, which looks like an
#     application bug for a surprisingly long time.
log "Capping the systemd journal"
install -d -m 0755 /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/99-cloud-agent.conf <<'EOF'
[Journal]
# Persist across reboots — the logs from before a crash are the ones you want.
Storage=persistent
# Hard ceiling on total journal size, and on any single rotated file.
SystemMaxUse=1G
SystemMaxFileSize=128M
# Discard anything older than two weeks regardless of size.
MaxRetentionSec=2week
EOF
systemctl restart systemd-journald

# (b) Anything the app writes as a file into /var/log/cloud-agent.
log "Configuring logrotate for ${LOG_DIR}"
cat >/etc/logrotate.d/cloud-agent <<EOF
${LOG_DIR}/*.log {
    daily
    rotate 14
    # Compress, but not the most recent rotation: the file you are most
    # likely to want to grep stays plain text for one more day.
    compress
    delaycompress
    # Do not fail the whole logrotate run if the app has not created a log
    # file yet. Without this a fresh host emails an error every night.
    missingok
    notifempty
    # Rotate by copying and truncating instead of renaming. A long-running
    # process holds an open file descriptor; a rename leaves it writing to a
    # file with no name, which fills the disk invisibly. copytruncate keeps
    # the descriptor valid without needing the app to reopen its log.
    copytruncate
    su ${SERVICE_USER} ${SERVICE_USER}
    create 0640 ${SERVICE_USER} ${SERVICE_USER}
}
EOF

# Validate the config now rather than discovering it is malformed at 3am.
logrotate --debug /etc/logrotate.d/cloud-agent >/dev/null

# (c) Docker's own container logs. Sandboxes produce a lot of output, and
#     the default json-file driver has NO size limit — one chatty run can
#     write gigabytes. Set a global default so every container gets a cap
#     whether or not the code that created it remembered to ask for one.
log "Capping Docker container log size"
install -d -m 0755 /etc/docker
if [[ -f /etc/docker/daemon.json ]]; then
  # Merge rather than clobber: this host's daemon.json may already carry
  # settings this script knows nothing about.
  tmp="$(mktemp)"
  jq '. + {"log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"3"}}' \
    /etc/docker/daemon.json >"${tmp}"
  mv "${tmp}" /etc/docker/daemon.json
else
  cat >/etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "50m", "max-file": "3" }
}
EOF
fi
chmod 0644 /etc/docker/daemon.json
# A daemon reload applies log settings to NEW containers only; existing ones
# keep the driver they were created with. On a fresh host that is all of them.
systemctl reload docker || systemctl restart docker

# --- 7. done ---------------------------------------------------------------
log "Provisioning complete"
cat <<EOF

Installed:
  docker   $(docker --version)
  node     $(node -v)
  npm      $(npm -v)

Service user : ${SERVICE_USER} (in the docker group — effectively host root)
Releases     : ${APP_ROOT}/releases, symlinked from ${APP_ROOT}/current
Config       : ${CONFIG_DIR}/cloud-agent.env  <-- fill this in
Logs         : journalctl -u cloud-agent -f

Not done by this script, on purpose:
  - deploying the application
  - installing the systemd units
  - starting the service

Next: deploy/README.md, "First deploy".
EOF
