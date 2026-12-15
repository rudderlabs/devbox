import { parseApiConfig } from "./apiConfig";
import { pickForwardedEnv } from "./forwardedEnv";
import { optionalNumber, parseTrustList } from "./integrations/env";
import { parseGithubTokenSettings } from "./integrations/github/token";
import { parseSlackConfig } from "./integrationsConfig";
import { parsePreviewConfig } from "./previewConfig";
import {
  parseGitlabBaseUrl,
  parseSandboxExtraEnv,
  parseSandboxGitIdentity,
  parseSandboxGitlabGitIdentity,
  parseSandboxLabels,
  parseSandboxRuntimeConfig,
} from "./sandboxConfig";
import { parseTaskKeyPrefixFlags } from "./services/experimentalFlags";

const taskPollIntervalMs = Number(process.env.TASK_POLL_INTERVAL_MS ?? 5000);

// Lease is generous (120s) to cover long GC pauses, Linear API latency spikes,
// and file reads from the sandbox. Longer is safer: it prevents a peer pod from
// reclaiming the task mid-transition and racing on handler emits. The cost is
// slower recovery on a genuinely-dead pod, which is acceptable since task work
// is minutes-long to begin with.
const leaseTimeoutMs = Number(process.env.LEASE_TIMEOUT_MS ?? 120000);
if (leaseTimeoutMs <= taskPollIntervalMs) {
  throw new Error(
    `LEASE_TIMEOUT_MS (${leaseTimeoutMs}) must be greater than TASK_POLL_INTERVAL_MS (${taskPollIntervalMs}); ` +
      "a slow tick would otherwise self-evict an active task",
  );
}

// optionalNumber lets a present, finite 0/negative value through (a documented
// intentional disable for knobs like the ci_result loop breaker) — but for a
// TIMEOUT, 0/negative means "expire immediately," not "off": every reconcile
// Files-API call would instant-timeout fleet-wide instead of being disabled.
const reconcileFilesTimeoutMs = optionalNumber(
  process.env,
  "SANDBOX_RECONCILE_FILES_TIMEOUT_MS",
  20_000,
);
if (reconcileFilesTimeoutMs <= 0) {
  throw new Error(
    `SANDBOX_RECONCILE_FILES_TIMEOUT_MS (${reconcileFilesTimeoutMs}) must be a positive number; ` +
      "a value <= 0 would instant-timeout every reconcile Files-API call",
  );
}

const sandbox = parseSandboxRuntimeConfig(process.env);

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://devbox:devbox@localhost:5432/devbox",
  port: Number(process.env.PORT ?? 3000),
  autoMigrate: process.env.AUTO_MIGRATE === "true",
  podId: crypto.randomUUID(),
  taskPollIntervalMs,
  leaseTimeoutMs,
  shutdownDrainMs: Number(process.env.SHUTDOWN_DRAIN_MS ?? 10000),
  // Global cap across all pods. Enforced inside the claim CTE by counting
  // live-lease rows only — zombie rows from dead pods don't block new claims.
  maxConcurrentSandboxes: Number(process.env.MAX_CONCURRENT_SANDBOXES ?? 50),
  // Idle reaper: kill a sandbox after this long with no inbox/event activity
  // (default 15 min). Lease released, PVC stays — future inbox events
  // recreate the sandbox from PVC.
  idleSandboxKillMs: Number(process.env.IDLE_SANDBOX_KILL_MS ?? 15 * 60_000),
  // Backstop for a sandbox whose pod is still *Running* but whose execd Files
  // API keeps returning 5xx (events read / inbox write) — execd-dead behind a
  // healthy pod, not warming up. Fail the task after this long of *continuous*
  // Files-API unavailability instead of deferring the reconcile forever (a
  // silent wedge). Terminal or absent pods are caught immediately by the direct
  // pod-status check, so this timer only governs the dead-execd-behind-a-live-
  // pod case.
  sandboxFilesUnavailableFailMs: Number(
    process.env.SANDBOX_FILES_UNAVAILABLE_FAIL_MS ?? 10 * 60_000,
  ),
  // Grace for an ABSENT backing pod (kubectl NotFound). A pod can be briefly
  // absent between sandbox-create and scheduling, so we don't fail the first
  // time we see it gone — we wait this long for it to appear, then fail the
  // task. A pod that EXISTS in a terminal phase (Failed/Succeeded) is failed
  // immediately, with no grace.
  sandboxAbsentGraceMs: optionalNumber(process.env, "SANDBOX_ABSENT_GRACE_MS", 2 * 60_000),
  // Max automatic retries for a task whose SANDBOX failed (terminal/absent pod,
  // dead execd). Each retry kills the dead sandbox and RESUMES the task on the
  // SAME PVC (workspace / event cursor / PRs preserved); the lease is released so
  // any pod re-provisions it within the concurrency cap. Counted via a DURABLE
  // per-task counter in tasks.metadata.retryCount, so the budget is fleet-wide and
  // survives pod restart / lease takeover. It is a LIFETIME budget — NOT reset on a
  // clean reconcile; only a genuine re-delegation (a new Linear agent session →
  // restartTaskWithInbox) clears it. Past this many, the task is failed for good.
  // optionalNumber (not raw Number) so a non-numeric env throws at boot
  // rather than yielding NaN, which would make `attempt > NaN` always false and
  // silently disable the cap → an unbounded retry/sandbox-recreate loop.
  maxTaskRetries: optionalNumber(process.env, "MAX_TASK_RETRIES", 3),
  // Flags given to every task whose key starts with a prefix, worked out at each
  // sandbox create and never stored. Parsed by services/experimentalFlags.ts; a
  // bad value fails boot.
  taskKeyPrefixFlags: parseTaskKeyPrefixFlags(process.env),
  // Undefined unless SLACK_ENABLED=true; then SLACK_BOT_TOKEN (xoxb-…, posts
  // task-completion updates) is required, and so is SLACK_CHANNEL_ID (C…),
  // SLACK_THREAD_ATTACHMENT_SOURCE or both. The token
  // matches the /token/i log-redaction pattern. Parsed by integrationsConfig.ts.
  slack: parseSlackConfig(process.env),
  // GitHub's settings that belong to core, not to the GitHub integration,
  // whose own settings are parsed in integrations/github/config.ts: core
  // gives sandboxes their trust lists whether or not GitHub webhooks are on.
  // The token is read here too, though only the integration calls GitHub now
  // (replies, the onboarding comment, the assignee): with it off, the control
  // plane makes no GitHub call.
  codeHost: {
    // The control plane's own GitHub token (it runs outside the sandbox
    // egress path, so it needs a real one): GITHUB_TOKEN_FILE (a mounted
    // Secret, re-read on a TTL) or GITHUB_TOKEN. Parsed here only so a
    // deployment with neither fails at boot; the GitHub integration's client
    // reads the same two variables (integrations/github/token.ts).
    tokenSettings: parseGithubTokenSettings(process.env),
    // Orgs whose members, and logins of users, whose comments the agent
    // trusts. Forwarded to every sandbox for PR-discussion trust. The GitHub
    // integration reads the same variables for its own webhook trust gate.
    trustedOrgs: parseTrustList(process.env.GITHUB_TRUSTED_ORGS),
    trustedUsers: parseTrustList(process.env.GITHUB_TRUSTED_USERS),
  },
  // The GitLab instance's settings that belong to core, like GitHub's
  // above: sandboxes get the instance and the trust lists, and the control
  // plane has its own token, whether or not GitLab webhooks are on. The GitLab
  // integration's own settings are parsed in integrations/gitlab/config.ts.
  gitlab: {
    // The GitLab instance repos may live on (GITLAB_BASE_URL), forwarded to
    // sandboxes so the harness opens merge requests there. See sandboxConfig.ts.
    baseUrl: parseGitlabBaseUrl(process.env),
    // Groups whose members, and usernames of users, whose notes the agent
    // trusts. Forwarded to every sandbox for merge-request discussion trust.
    // The GitLab integration reads the same variables for its webhook gate.
    trustedGroups: parseTrustList(process.env.GITLAB_TRUSTED_GROUPS),
    trustedUsers: parseTrustList(process.env.GITLAB_TRUSTED_USERS),
  },
  opensandbox: {
    domain: process.env.OPENSANDBOX_DOMAIN ?? "localhost:8080",
    // Optional: local/dev deployments may not require API key auth.
    apiKey: process.env.OPENSANDBOX_API_KEY,
    // OpenSandbox SDK forwards this as resourceLimits.cpu.
    sandboxResourceCpu: process.env.SANDBOX_RESOURCE_CPU ?? "2",
    // OpenSandbox SDK forwards this as resourceLimits.memory.
    sandboxResourceMemory: sandbox.sandboxResourceMemory,
    timeoutSeconds: Number(process.env.SANDBOX_TIMEOUT_SECONDS ?? 1800),
    // The harness image (harness/). Its entrypoint runs once and exits, which
    // is what lets the monitor loop reach a terminal sandbox state.
    baseImage: sandbox.baseImage,
    // Default 30s isn't enough when the PVC is WaitForFirstConsumer and an
    // EBS snapshot restore happens at pod-schedule time. Bun's fetch aborts any
    // request that stays silent for 300s regardless of this value
    // (oven-sh/bun#16682), so above 300 it has no effect on the current runtime.
    // A create that outlives it is re-provisioned through the task's durable
    // retry budget (handleTaskError → retryTask, bounded by maxTaskRetries).
    requestTimeoutSeconds: Number(process.env.SANDBOX_REQUEST_TIMEOUT_SECONDS ?? 300),
    // Passed to the SDK but inert: both create paths use skipHealthCheck: true,
    // so the SDK never runs the readiness poll this bounds.
    readyTimeoutSeconds: Number(process.env.SANDBOX_READY_TIMEOUT_SECONDS ?? 300),
    // Bounds a single reconcile-tick Files-API call (readEvents/
    // sweepUndelivered), independent of requestTimeoutSeconds above — that one
    // stays long deliberately for sandbox creation/PVC restore, but a live
    // reconcile can't afford to wait that long: a hung upstream response would
    // block tick() past LEASE_TIMEOUT_MS and get the task's lease stolen by
    // another pod instead of retrying cleanly on this one. Validated above.
    reconcileFilesTimeoutMs,
    // Commit identity for sandboxes; see sandboxConfig.ts.
    gitIdentity: parseSandboxGitIdentity(process.env),
    gitlabGitIdentity: parseSandboxGitlabGitIdentity(process.env),
    // Labels for every sandbox, for an OpenSandbox server whose pod template
    // is not devbox's; see sandboxConfig.ts.
    sandboxLabels: parseSandboxLabels(process.env),
    // Only the reviewed HARNESS_* names in forwardedEnv.ts cross into the
    // sandbox. New harness settings require an explicit contract update, so
    // platform-injected variables and stray control-plane values stay out. Real
    // secrets never use a forwarded name; HARNESS_LLM_API_KEY is the egress
    // proxy's placeholder. Per-task #devbox:exp:FLAG tokens and
    // TASK_KEY_PREFIX_FLAGS can still force the corresponding HARNESS_EXP_FLAG
    // to "true".
    forwardedEnv: pickForwardedEnv(process.env),
    // Variables the deployment adds to every sandbox, each written out in
    // SANDBOX_EXTRA_ENV; see sandboxConfig.ts.
    extraEnv: parseSandboxExtraEnv(process.env),
    // ──── Workspace volume config ────
    // Every task gets its own workspace volume, minted at first provision and
    // kept for resumes until deleted by configured retention or operations.
    // `sandboxRuntime` picks where it is minted from:
    //   k8s    — PVC hydrated from the newest `readyToUse: true` VolumeSnapshot
    //            in `pvcNamespace` (the repo-snapshot-builder CronJob's output).
    //   docker — Docker named volume copied from `reposBaseVolume` (local
    //            stack; OpenSandbox's docker runtime maps claimName → volume).
    sandboxRuntime: sandbox.sandboxRuntime,
    reposBaseVolume: process.env.REPOS_BASE_VOLUME ?? "devbox-repos",
    // Filter discovery to snapshots whose name starts with this prefix. Our
    // periodic snapshotter names them `repos-<timestamp>`; override only if
    // a different stream should drive hydration.
    snapshotNamePrefix: process.env.SNAPSHOT_NAME_PREFIX ?? "repos-",
    reposMountPath: process.env.REPOS_MOUNT_PATH ?? "/workspace",
    pvcNamespace: sandbox.pvcNamespace,
    pvcStorageClass: sandbox.pvcStorageClass,
    pvcStorageSize: process.env.PVC_STORAGE_SIZE ?? "15Gi",
  },
  // /api settings. Parsed by apiConfig.ts; a bad value fails boot.
  api: parseApiConfig(process.env),
  // Preview settings, off by default. Parsed by previewConfig.ts; a bad value
  // fails boot.
  preview: parsePreviewConfig(process.env),
};
