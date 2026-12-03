#!/bin/bash
set -e

# ── Feature gate ─────────────────────────────────────────────────────────────
# IRON_PROXY_EGRESS defaults to off so the image runs cleanly outside a
# proxied environment (laptop / CI). When egress is routed through iron-proxy,
# set it to true: that enables the CA install and the GitHub HTTPS auth below.
# The local stack bakes it in via `make build IRON_PROXY_CA=...`.
IRON_PROXY_EGRESS="${IRON_PROXY_EGRESS:-false}"

# ── iron-proxy CA trust ──────────────────────────────────────────────────────
# The proxy CA is mounted at /run/iron-proxy/ca.crt. The plain image has no
# cert baked in; only the local-stack layer (`make build IRON_PROXY_CA=...`)
# does.
IRON_PROXY_CA="/run/iron-proxy/ca.crt"
if [ "$IRON_PROXY_EGRESS" = "true" ] && [ -f "$IRON_PROXY_CA" ]; then
  # System trust store — used by curl, git, Node TLS, etc.
  cp "$IRON_PROXY_CA" /usr/local/share/ca-certificates/iron-proxy.crt
  update-ca-certificates >/dev/null 2>&1
fi

# ── GitHub HTTPS auth via iron-proxy ────────────────────────────────────────
# Native git clone/fetch/push inside the sandbox talks to github.com over
# HTTPS. We install a dummy Basic auth header here; iron-proxy swaps the token
# for a real GitHub token at egress, so no live credential is written into git
# config inside the sandbox. Skip outside iron-proxy — the dummy token would
# break real git pushes.
if [ "$IRON_PROXY_EGRESS" = "true" ]; then
  GITHUB_GIT_TOKEN="${GITHUB_TOKEN:-${GITHUB_PROXY_TOKEN:-proxy-github-dummy-token}}"
  GITHUB_BASIC="$(printf 'x-access-token:%s' "$GITHUB_GIT_TOKEN" | base64 | tr -d '\n')"
  git config --global --unset-all url."https://github.com/".insteadOf >/dev/null 2>&1 || true
  git config --global --add url."https://github.com/".insteadOf "git@github.com:"
  git config --global --add url."https://github.com/".insteadOf "ssh://git@github.com/"
  git config --global --add url."https://github.com/".insteadOf "git://github.com/"
  git config --global --unset-all http.https://github.com/.extraHeader >/dev/null 2>&1 || true
  git config --global http.https://github.com/.extraHeader "Authorization: Basic $GITHUB_BASIC"
fi

# ── GitLab HTTPS auth via iron-proxy ────────────────────────────────────────
# The same scheme for the configured GitLab instance (GITLAB_BASE_URL, set by
# the control plane from the chart's gitlab.baseUrl): git sends a dummy Basic
# credential for that host and iron-proxy swaps in the real group token at
# egress. GitLab accepts any user name with a token as the password; oauth2
# is the documented one. SSH remotes are rewritten to HTTPS so they go
# through the proxy too, as for GitHub. Nothing is set when GitLab is off.
if [ "$IRON_PROXY_EGRESS" = "true" ] && [ -n "${GITLAB_BASE_URL:-}" ]; then
  GITLAB_URL="${GITLAB_BASE_URL%/}/"
  GITLAB_HOST="$(printf '%s' "$GITLAB_URL" | sed -E 's#^[a-z]+://([^/]+)/.*#\1#')"
  GITLAB_GIT_TOKEN="${GITLAB_TOKEN:-${GITLAB_PROXY_TOKEN:-proxy-gitlab-dummy-token}}"
  GITLAB_BASIC="$(printf 'oauth2:%s' "$GITLAB_GIT_TOKEN" | base64 | tr -d '\n')"
  git config --global --unset-all url."$GITLAB_URL".insteadOf >/dev/null 2>&1 || true
  git config --global --add url."$GITLAB_URL".insteadOf "git@$GITLAB_HOST:"
  git config --global --add url."$GITLAB_URL".insteadOf "ssh://git@$GITLAB_HOST/"
  git config --global --unset-all http."$GITLAB_URL".extraHeader >/dev/null 2>&1 || true
  git config --global http."$GITLAB_URL".extraHeader "Authorization: Basic $GITLAB_BASIC"
fi

# ── Repo ownership ──────────────────────────────────────────────────────────
# On Kubernetes the workspace is restored from a snapshot the builder cloned as
# uid 1000, but the harness runs as root, so git refuses the repos as "dubious
# ownership" (exit 128). The sandbox owns all of /workspace, so trust every
# directory. --system: the setting holds whatever HOME a git call runs with.
# Not '/workspace/*': git before 2.46 (such as bookworm's 2.39) does not
# support a trailing /* and still refuses the repos, and derived images may
# still use such a base.
git config --system --replace-all safe.directory '*'

# ── Steps of a derived image ────────────────────────────────────────────────
# An image built on this one puts its own start-up steps in this directory,
# for example one that starts a service its agents need. Each *.sh file there
# is run with bash, as root, in name order, after everything above and before
# the harness daemon starts. The names are sorted in the C locale, byte by
# byte, so the order does not depend on the image's locale: digits come before
# capitals, and capitals before small letters. A step runs as a child process:
# what it exports does not reach the daemon, and a process it leaves in the
# background keeps running. A step that fails stops the bootstrap, so the
# sandbox never starts half set up; a step that must not stop it handles its
# own errors.
BOOTSTRAP_DIR="${DEVBOX_BOOTSTRAP_DIR:-/etc/devbox/bootstrap.d}"
if [ -d "$BOOTSTRAP_DIR" ]; then
  steps=()
  while IFS= read -r -d '' step; do
    steps+=("$step")
  done < <(
    LC_ALL=C
    printf '%s\0' "$BOOTSTRAP_DIR"/*.sh
  )
  for step in "${steps[@]}"; do
    # No match leaves the pattern itself; a directory may be named *.sh.
    [ -f "$step" ] || continue
    echo "bootstrap: running $step" >&2
    rc=0
    bash "$step" || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "bootstrap: $step failed (rc=$rc)" >&2
      exit "$rc"
    fi
  done
fi
