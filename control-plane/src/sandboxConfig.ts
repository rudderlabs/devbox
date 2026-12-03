// Sandbox runtime settings. Pure: takes the env, so it is
// testable without mocking ../config. config.ts calls it at startup; a bad
// value fails boot. Empty values count as unset.

import { CONTROL_PLANE_DERIVED_HARNESS_ENV_NAMES, isForwardedHarnessEnvName } from "./forwardedEnv";

export type SandboxRuntime = "k8s" | "docker";

export type SandboxRuntimeConfig = {
  sandboxRuntime: SandboxRuntime;
  baseImage: string;
  sandboxResourceMemory: string;
  pvcNamespace: string;
  pvcStorageClass: string;
};

export function parseSandboxRuntimeConfig(
  env: Record<string, string | undefined>,
): SandboxRuntimeConfig {
  // docker by default, so a bare `bun run` of the control plane works; the
  // chart and docker-compose.yml set it explicitly.
  const runtime = env.SANDBOX_RUNTIME || "docker";
  if (runtime !== "k8s" && runtime !== "docker") {
    throw new Error(`SANDBOX_RUNTIME must be "k8s" or "docker" (got "${runtime}")`);
  }
  // No default: storage classes differ per cluster.
  const pvcStorageClass = env.PVC_STORAGE_CLASS?.trim() ?? "";
  if (runtime === "k8s" && !pvcStorageClass) {
    throw new Error("PVC_STORAGE_CLASS is required when SANDBOX_RUNTIME=k8s");
  }
  return {
    sandboxRuntime: runtime,
    // The tag `make -C harness build IRON_PROXY_CA=...` produces.
    baseImage: env.SANDBOX_IMAGE || "devbox-dev:local",
    sandboxResourceMemory: env.SANDBOX_RESOURCE_MEMORY || "8Gi",
    pvcNamespace: env.PVC_NAMESPACE || "devbox-sandboxes",
    pvcStorageClass,
  };
}

export type GitIdentity = { name: string; email: string };

// The commit identity sandboxes use (GIT_AUTHOR_* / GIT_COMMITTER_*). The
// local image bakes one in; on Kubernetes the chart sets these.
export function parseSandboxGitIdentity(
  env: Record<string, string | undefined>,
): GitIdentity | undefined {
  const name = env.SANDBOX_GIT_NAME?.trim();
  const email = env.SANDBOX_GIT_EMAIL?.trim();
  if (!name && !email) return undefined;
  if (!name || !email) {
    throw new Error("SANDBOX_GIT_NAME and SANDBOX_GIT_EMAIL must be set together");
  }
  return { name, email };
}

// The commit identity for repos on the GitLab instance (the chart's
// gitlab.git, the installer's from the token's user). A sandbox has one
// identity of its own, the GitHub user's or App bot's; without this one,
// commits on GitLab would carry that GitHub name. Both or neither.
export function parseSandboxGitlabGitIdentity(
  env: Record<string, string | undefined>,
): GitIdentity | undefined {
  const name = env.SANDBOX_GITLAB_GIT_NAME?.trim();
  const email = env.SANDBOX_GITLAB_GIT_EMAIL?.trim();
  if (!name && !email) return undefined;
  if (!name || !email) {
    throw new Error("SANDBOX_GITLAB_GIT_NAME and SANDBOX_GITLAB_GIT_EMAIL must be set together");
  }
  return { name, email };
}

// The one self-managed GitLab instance sandboxes may push to and open merge
// requests on (GITLAB_BASE_URL; the chart sets it from gitlab.baseUrl).
// Normalised to scheme://host[/prefix] with no trailing slash, so the harness,
// the proxy allowlist and the snapshot builder all compare the same string.
// Undefined when GitLab is not configured. Like llm.baseUrl, it must use the
// default port: iron-proxy intercepts only 80 and 443.
export function parseGitlabBaseUrl(env: Record<string, string | undefined>): string | undefined {
  const raw = env.GITLAB_BASE_URL?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`GITLAB_BASE_URL must be an http(s) URL (got "${raw}")`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`GITLAB_BASE_URL must be an http(s) URL (got "${raw}")`);
  }
  if (url.port) {
    throw new Error(`GITLAB_BASE_URL must use the default port (80 or 443), got ${url.port}`);
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error("GITLAB_BASE_URL must not have a query, fragment or credentials");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

// Names the control plane sets on a sandbox itself, or whose value it relies
// on. SANDBOX_EXTRA_ENV may not carry them. A test checks that every name
// SandboxManager sets is here.
const CONTROL_PLANE_SANDBOX_ENV_NAMES = new Set<string>([
  "WORKSPACE",
  "GITLAB_BASE_URL",
  "IRON_PROXY_EGRESS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  // The daemon's own directory and its per-round files. The control plane
  // reads and writes files under WORKSPACE/.harness and needs them there.
  "DEVBOX_DIR",
  "DEVBOX_EVENTS_FILE",
  "DEVBOX_EVENTS_LOCK",
  "DEVBOX_INBOX_ID",
  "DEVBOX_TARGET_IDS",
  ...CONTROL_PLANE_DERIVED_HARNESS_ENV_NAMES,
]);

// The tokens git sends from a sandbox. bootstrap.sh puts GITHUB_TOKEN or
// GITLAB_TOKEN (or the *_PROXY_TOKEN one) into git's HTTPS header in place of
// the dummy token iron-proxy swaps for the real one. A real token set here
// would be a live credential in the sandbox, which the agent can read.
const SANDBOX_GIT_TOKEN_ENV_NAMES = new Set<string>([
  "GITHUB_TOKEN",
  "GITHUB_PROXY_TOKEN",
  "GITLAB_TOKEN",
  "GITLAB_PROXY_TOKEN",
]);

// The harness's own settings all start with this: where bootstrap.sh looks
// for start-up steps, and where the daemon finds its scripts, prompts and
// skills. Pointed at the task's volume, which the agent writes to and which
// outlives a sandbox, they would let an agent leave steps that run as root
// the next time the sandbox starts. The whole prefix is refused, so a name
// the harness reads later is covered too.
const HARNESS_OWN_ENV_PREFIX = "DEVBOX_";

/** Why SANDBOX_EXTRA_ENV may not set `name`, or undefined when it may. */
export function sandboxExtraEnvNameError(name: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    return `"${name}" is not a valid environment variable name`;
  }
  if (isForwardedHarnessEnvName(name)) {
    return `${name} is a harness setting the control plane forwards; set it on the control plane instead`;
  }
  if (CONTROL_PLANE_SANDBOX_ENV_NAMES.has(name)) {
    return `${name} is set by the control plane and cannot be overridden`;
  }
  if (SANDBOX_GIT_TOKEN_ENV_NAMES.has(name)) {
    return `${name} is the token git sends from a sandbox; iron-proxy swaps in the real one, and a sandbox must not hold it`;
  }
  if (name.startsWith(HARNESS_OWN_ENV_PREFIX)) {
    return `${name} starts with ${HARNESS_OWN_ENV_PREFIX}, which is for the harness's own settings`;
  }
  return undefined;
}

// Variables a deployment adds to every sandbox: SANDBOX_EXTRA_ENV, a JSON
// object of name to string value. This is how an image built on the harness
// image gets its own settings, such as a plugin's, without a new image for
// each change. It is not forwarding: every name and value is written out by
// the operator, so nothing from the control plane's own environment can reach
// a sandbox through it. A sandbox holds no real credentials, so no value here
// may be a secret.
export function parseSandboxExtraEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const raw = env.SANDBOX_EXTRA_ENV?.trim();
  if (!raw) return {};
  const shape = "SANDBOX_EXTRA_ENV must be a JSON object of string values";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${shape} (it is not valid JSON)`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(shape);
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    const error = sandboxExtraEnvNameError(name);
    if (error) throw new Error(`SANDBOX_EXTRA_ENV: ${error}`);
    if (typeof value !== "string") {
      throw new Error(`SANDBOX_EXTRA_ENV: the value of ${name} must be a string`);
    }
    out[name] = value;
  }
  return out;
}
