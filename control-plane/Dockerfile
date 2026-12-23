FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS runtime
WORKDIR /app
ENV NODE_ENV=production

# kubectl is required at runtime: src/clients/k8s.ts shells out to it for
# VolumeSnapshot/PVC operations because Bun's node:https mTLS path is broken
# (oven-sh/bun#21643). In-cluster auth uses the SA token mounted by k8s, so
# kubectl works without extra config. Pinned to track recent Kubernetes minors.
#
# SHA256s are pinned in the Dockerfile (not fetched at build time) so a
# compromised dl.k8s.io mirror can't serve a matching binary+sha pair. When
# bumping KUBECTL_VERSION, update both digests from the upstream
# kubectl.sha256 files for each arch.
ARG KUBECTL_VERSION=v1.37.4
ARG KUBECTL_SHA256_AMD64=dbb78632a3ce9f64c5dbe98bf4200d3063ef67f806745cdf95caf0e1497f4ca8
ARG KUBECTL_SHA256_ARM64=266da77a984d697e61062c7e37ddfee81b95804913ea7e564a9188a04784d871
# git and openssl: the chart's snapshot builder and bootstrap Job run in this image.
# The upgrade picks up Debian security fixes newer than the pinned base digest.
RUN set -eux \
  && apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends curl ca-certificates git openssl \
  && apt-mark manual ca-certificates git openssl \
  && arch="$(dpkg --print-architecture)" \
  && case "${arch}" in \
       amd64) expected="${KUBECTL_SHA256_AMD64}" ;; \
       arm64) expected="${KUBECTL_SHA256_ARM64}" ;; \
       *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
     esac \
  && curl -fsSLo /usr/local/bin/kubectl \
       "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl" \
  && echo "${expected}  /usr/local/bin/kubectl" | sha256sum -c - \
  && chmod +x /usr/local/bin/kubectl \
  && kubectl version --client \
  && apt-get purge -y curl \
  && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules ./node_modules
COPY --chown=bun:bun package.json bun.lock ./
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun scripts ./scripts
COPY --chown=bun:bun drizzle ./drizzle

USER bun
EXPOSE 3000
CMD ["bun", "run", "start"]
