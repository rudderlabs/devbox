# Extending the harness image

Each sandbox runs the harness image, `rudderlabs/devbox-harness`. It
has Python with `uv` (no system `pip`; `python -m venv` still provides one),
Node.js 24 with pnpm and yarn, Bun, native Go 1.27.3, a C/C++ toolchain
(`build-essential`), `git`, `gh`, `jq`, `make` and `ripgrep`. If your repos
need more, such as a JDK, build an image on top of it.

Sandboxes reach only GitHub and the LLM host, so the agent cannot download
tools or packages from other hosts while it works. Bake them into the image.
`ironProxy.extraAllowlist` can open more hosts through iron-proxy (rules of
`{host, methods, paths}`), but each one widens what a sandbox can reach.

## Build and push

[examples/Dockerfile.harness](examples/Dockerfile.harness) adds a JDK and
Maven:

```dockerfile
ARG DEVBOX_VERSION=0.1.0
FROM rudderlabs/devbox-harness:${DEVBOX_VERSION}
RUN apt-get update \
    && apt-get install -y --no-install-recommends openjdk-17-jdk-headless maven \
    && rm -rf /var/lib/apt/lists/*
```

```bash
docker build -f docs/kubernetes/examples/Dockerfile.harness -t <registry>/devbox-harness-java:0.1.0 .
docker push <registry>/devbox-harness-java:0.1.0
```

Build for your nodes' architecture (`docker buildx build --platform …`).

## Use it

```yaml
images:
  harness: <registry>/devbox-harness-java
sandbox:
  imagePullSecrets: [{ name: <pull-secret> }]   # for a private registry
```

- `images.tag` is the tag of both devbox images, the control plane's and the
  harness's, and defaults to the chart's `appVersion`. Either tag your image
  with the same version, or give it a tag of its own in `images.harnessTag`.
  Build it again on every devbox upgrade either way: it is built on the
  harness image of one devbox version.
- To pin an image, put its digest after the tag: `images.harnessTag:
  "1.4.0@sha256:<digest>"`. `images.controlPlaneTag` does the same for the
  control-plane image.
- `sandbox.imagePullSecrets` names Secrets in the `devbox-sandboxes`
  namespace:

  ```bash
  kubectl -n devbox-sandboxes create secret docker-registry <pull-secret> \
    --docker-server=<registry> --docker-username=<user> --docker-password=<password>
  ```

Run the installer again, or apply the chart with GitOps. New sandboxes use the
image; running ones keep theirs until they stop.

## Run your own steps when a sandbox starts

Put shell scripts in `/etc/devbox/bootstrap.d/` to run your own steps each
time a sandbox starts, for example to start a service your repos' tests need:

```dockerfile
COPY 10-start-cache.sh /etc/devbox/bootstrap.d/10-start-cache.sh
```

```bash
#!/bin/bash
# /etc/devbox/bootstrap.d/10-start-cache.sh
redis-server --daemonize yes --logfile /var/log/redis.log
```

- `bootstrap` runs every `*.sh` file in the directory with `bash`, as root, in
  name order. It runs them after its own setup, so the iron-proxy CA is
  trusted and `git` is set up, and before the harness daemon starts. A file
  does not need the executable bit. Other files are ignored.
- Start each name with two digits, such as `10-` and `20-`. The names are
  sorted byte by byte (the C locale), whatever the image's locale is, so
  `10-x.sh` runs before `9-x.sh`, and `B.sh` before `a.sh`.
- A step runs each time a sandbox starts, which includes a sandbox that is
  recreated from its volume. `/workspace` is the task's volume and keeps what
  an earlier start wrote there; the rest of the file system is new each time.
- A process a step leaves in the background keeps running beside the daemon.
- A step runs as a child process, so a variable it exports does not reach the
  daemon or a later step. Set those with `ENV` in the image, or with
  `sandbox.extraEnv` in the chart.
- **A step that fails stops the sandbox.** `bootstrap` exits with the step's
  exit code, the daemon never starts, and the task fails. That is the right
  outcome when the sandbox would be unusable without the step. A step that
  must not stop the sandbox handles its own errors and exits 0.
- A step has no time limit of its own. One that never returns holds the
  sandbox until its lifetime ends (`SANDBOX_TIMEOUT_SECONDS`), and the daemon
  never starts.
- The sandbox's network rules apply to a step: it reaches only what iron-proxy
  allows.

## Add your own code

Tools are not the only thing an image can add. A [harness plugin](../plugins.md)
is a Python package the image installs next to the harness; the harness calls
it when its daemon starts.

## The compatibility contract

An image works as a harness image if it keeps what the base image provides:

- **The entrypoint.** The control plane starts every sandbox with
  `/usr/local/bin/harness-entrypoint`, whatever the image's own `ENTRYPOINT`.
  It runs `/usr/local/bin/bootstrap`, then the harness daemon. Keep both, and
  the harness in `/opt/harness`.
- **`bootstrap.sh` (installed as `/usr/local/bin/bootstrap`).** On Kubernetes
  the control plane sets `IRON_PROXY_EGRESS=true`. bootstrap then adds the
  iron-proxy CA to the system trust store (`update-ca-certificates`) and makes
  `git` use HTTPS with a dummy token for `github.com`, which iron-proxy swaps
  for the real one. It needs `bash`, `git`, `base64` and
  `update-ca-certificates`. Add your own steps in `/etc/devbox/bootstrap.d/`
  ([above](#run-your-own-steps-when-a-sandbox-starts)); do not replace the
  script.
- **The CA at `/run/iron-proxy/ca.crt`.** The sandbox pod mounts it there. The
  control plane also sets `NODE_EXTRA_CA_CERTS=/run/iron-proxy/ca.crt` and
  points `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE` at the
  system bundle. Tools you add must trust the system bundle or one of these.
  A tool with its own trust store needs the CA added at start; Debian's JDK
  packages pick it up through `update-ca-certificates`.
- **`/workspace`.** The task's volume is mounted there, with each repo at
  `/workspace/<repo>`. Anything the image puts in `/workspace` is hidden.
- **Root.** The sandbox runs as root, so bootstrap can change the trust store.
  Do not add a `USER`.
