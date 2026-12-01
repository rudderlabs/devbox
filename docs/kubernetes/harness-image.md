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
  harness's, and defaults to the chart's `appVersion`. Tag your image with the same
  version, and build it again on every devbox upgrade.
- `sandbox.imagePullSecrets` names Secrets in the `devbox-sandboxes`
  namespace:

  ```bash
  kubectl -n devbox-sandboxes create secret docker-registry <pull-secret> \
    --docker-server=<registry> --docker-username=<user> --docker-password=<password>
  ```

Run the installer again, or apply the chart with GitOps. New sandboxes use the
image; running ones keep theirs until they stop.

## Add your own code

Tools are not the only thing an image can add. A [harness plugin](../plugins.md)
is a Python package the image installs next to the harness; the harness calls
it when its daemon starts.

## Pull from a private registry inside a sandbox

A tool in the sandbox that pulls container images, such as Docker in a harness
image that includes it, can pull from a private registry without the
registry's password ever being in the sandbox. Name the registry in
`ironProxy.registries`, with a Secret in the `devbox` namespace that holds the
password:

```yaml
ironProxy:
  registries:
    - host: registry.example.com
      existingSecret: registry-credentials
      key: password        # the default
```

```bash
kubectl -n devbox create secret generic registry-credentials \
  --from-literal=password=<password-or-token>
```

In the sandbox, log in with the registry's real user name and the placeholder
`proxy-registry-dummy-token` as the password:

```bash
printf %s proxy-registry-dummy-token \
  | docker login registry.example.com --username <user> --password-stdin
```

Docker sends the placeholder as the password of a Basic `Authorization`
header. iron-proxy swaps it for the Secret's value on requests to that host,
and to no other. Without the placeholder, a request goes out as it came.

- **Pulls only.** Each entry allows `GET` and `HEAD` under `/v2/` on its host.
  iron-proxy refuses a push, which needs `POST`, `PUT` or `PATCH`.
- **Scope the credential.** Anything in the sandbox, the agent included, can
  pull whatever this credential can read on that registry. Give it read
  access to the repositories a sandbox needs, and no more.
- **The exact value.** iron-proxy sends the key's bytes as they are, so a
  trailing newline makes the password wrong. `--from-literal` adds none.
- **You create the Secret and keep it fresh.** The chart only names it. Create
  it before you add the entry: a new iron-proxy pod cannot start without it.
  For a registry whose tokens expire, rewrite the Secret on your own schedule.
  iron-proxy reads the mounted file again every minute, so a new value needs
  no restart.
- **Layer downloads from another host.** Some registries redirect a layer
  download to a storage host. Add that host to `ironProxy.extraAllowlist`,
  with `GET` and `HEAD` only. The password is swapped only on the registry's
  own host.
- **The host, exactly.** A host name in lower case, on port 443: no scheme,
  port, path or wildcard. One host has one credential.
- **The certificate.** The sandbox sees iron-proxy's certificate for the
  registry, as for every host, so the client has to trust
  [the CA the sandbox is given](#the-compatibility-contract).

This covers a registry that takes the Basic header itself: a self-hosted
registry with a password file does, and so does Amazon ECR, with the user
`AWS` and an authorization token as the password. A registry that sends
clients to a separate token service first is not covered.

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
  `update-ca-certificates`.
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
