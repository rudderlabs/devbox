import type { CommandExecution, SandboxInfo, Volume } from "@alibaba-group/opensandbox";
import {
  ConnectionConfig,
  Sandbox,
  SandboxApiException,
  SandboxManager as SdkSandboxManager,
} from "@alibaba-group/opensandbox";
import * as dockerClient from "../clients/docker";
import {
  createPvcFromSnapshot,
  deletePvc,
  getLatestVolumeSnapshotName,
  getSandboxPodStatus,
  isK8sNotFoundError,
  listPodsUsingPvc,
  type PodStatus,
  type PvcPod,
  pvcExists,
} from "../clients/k8s";
import { logger } from "../logger";

export type { PodStatus } from "../clients/k8s";

export type DockerVolumeClient = Pick<
  typeof dockerClient,
  | "createVolumeFromBase"
  | "removeVolume"
  | "volumeExists"
  | "listContainersUsingVolume"
  | "getSandboxContainerStatus"
>;

import {
  PvcNotFoundError,
  SandboxCreateError,
  SandboxFilesTimeoutError,
  SandboxLabelsMissingError,
} from "../errors";
import type { GitIdentity } from "../sandboxConfig";
import type { HarnessEvent } from "../types/harnessEvent";
import { parsePreviewManifest } from "../types/preview";
import { experimentalEnvName } from "./experimentalFlags";

export type SandboxCreateParams = {
  taskId: string;
  externalId: string;
  source: string;
  metadata: unknown;
  experimentalFlags?: string[];
};

// The sandbox workspace root. Single source of truth: CP passes this to the
// sandbox as the WORKSPACE env var, and the daemon derives its .harness dir
// (= WORKSPACE/.harness) and every path under it from this one value, so the
// env and the daemon's paths can't drift.
const WORKSPACE = "/workspace";

// On Kubernetes the iron-proxy CA is mounted at /run/iron-proxy/ca.crt by the
// sandbox pod template, and bootstrap.sh adds it to the system bundle. The
// local Docker image bakes the same settings in (harness/Makefile).
export const K8S_EGRESS_ENV: Readonly<Record<string, string>> = {
  IRON_PROXY_EGRESS: "true",
  NODE_EXTRA_CA_CERTS: "/run/iron-proxy/ca.crt",
  SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
  CURL_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
};
// The harness working dir inside the sandbox — inbox task files, events.jsonl,
// and the inbox lock all live under here. CP builds every Files-API path from
// it; mirrors the daemon's own WORKSPACE/.harness derivation.
const HARNESS_DIR = `${WORKSPACE}/.harness`;

export type SandboxManagerOptions = {
  domain: string;
  apiKey?: string;
  baseImage: string;
  timeoutSeconds: number;
  resourceCpu: string;
  resourceMemory: string;
  reposMountPath: string;
  requestTimeoutSeconds: number;
  readyTimeoutSeconds: number;
  // See config.ts's reconcileFilesTimeoutMs comment: bounds a single
  // reconcile-tick Files-API call, independent of requestTimeoutSeconds.
  reconcileFilesTimeoutMs: number;
  gitIdentity?: GitIdentity;
  // The commit identity for repos on the GitLab instance; the harness applies
  // it per repo (HARNESS_GITLAB_GIT_NAME / _EMAIL).
  gitlabGitIdentity?: GitIdentity;
  // Labels for every sandbox (SANDBOX_LABELS), sent with the control plane's
  // own tags as the sandbox's metadata. OpenSandbox's Kubernetes runtime
  // copies metadata onto the sandbox's pod as labels.
  sandboxLabels?: Record<string, string>;
  // How long, and how often, the control plane looks for a new sandbox's pod
  // to check those labels on it. Defaults: 30 s, every second. Tests shorten
  // them.
  labelCheckTimeoutMs?: number;
  labelCheckIntervalMs?: number;
  // Where each task's workspace volume is minted from (see config.ts):
  // k8s → PVC from the latest ready VolumeSnapshot in `pvcNamespace`, resolved
  // at creation time so each task gets the freshest repos; docker → Docker
  // named volume copied from `reposBaseVolume`.
  sandboxRuntime: "k8s" | "docker";
  reposBaseVolume: string;
  // Docker volume client; tests inject a fake instead of mock.module, whose
  // Linux cross-file leak would reach the real client's own tests.
  docker?: DockerVolumeClient;
  // Optional name-prefix filter applied to k8s snapshot discovery.
  snapshotNamePrefix: string;
  pvcNamespace: string;
  pvcStorageClass: string;
  pvcStorageSize: string;
  // Explicitly allowlisted HARNESS_* configuration, set on the sandbox
  // unchanged; the harness reads these names directly.
  forwardedEnv: Record<string, string>;
  // Variables the deployment adds to every sandbox (SANDBOX_EXTRA_ENV). Set
  // first, so nothing here replaces a value the control plane sets itself.
  extraEnv?: Record<string, string>;
  // Comma-separated GitHub orgs whose members, and logins of users, are trusted
  // as PR-discussion authors. Forwarded as HARNESS_TRUSTED_ORGS and
  // HARNESS_TRUSTED_USERS; undefined → not set on the sandbox.
  trustedOrgs?: string;
  trustedUsers?: string;
  // The GitLab trust lists (config.gitlab.trustedGroups/trustedUsers), the
  // same way: HARNESS_GITLAB_TRUSTED_GROUPS and HARNESS_GITLAB_TRUSTED_USERS.
  gitlabTrustedGroups?: string;
  gitlabTrustedUsers?: string;
  // The configured GitLab instance (config.gitlab.baseUrl), forwarded as
  // GITLAB_BASE_URL so the harness recognises its remotes; undefined → not set.
  gitlabBaseUrl?: string;
};

// A pod, or a Docker container, known to belong to a sandbox.
type SandboxPod = PvcPod & { sandboxId: string };

// Contract with the sandbox image (harness/Dockerfile): it installs the task
// runner at this path. SDK's default entrypoint (`tail -f /dev/null`) would
// override the image's ENTRYPOINT, so we pass this explicitly.
const HARNESS_ENTRYPOINT = ["/usr/local/bin/harness-entrypoint"];

// Wraps @alibaba-group/opensandbox with a handle cache so adoption + monitor
// loops don't re-connect on every tick. Owned by the task processor.
export class SandboxManager {
  private readonly connectionConfig: ConnectionConfig;
  private readonly baseImage: string;
  private readonly timeoutSeconds: number;
  private readonly resource: Record<string, string>;
  private readonly reposMountPath: string;
  private readonly handles = new Map<string, Sandbox>();
  private readonly sdkManager: SdkSandboxManager;
  private readonly readyTimeoutSeconds: number;
  private readonly reconcileFilesTimeoutMs: number;
  private readonly gitIdentity: GitIdentity | undefined;
  private readonly gitlabGitIdentity: GitIdentity | undefined;
  private readonly sandboxLabels: Record<string, string>;
  private readonly labelCheckTimeoutMs: number;
  private readonly labelCheckIntervalMs: number;
  private readonly sandboxRuntime: "k8s" | "docker";
  private readonly reposBaseVolume: string;
  private readonly docker: DockerVolumeClient;
  private readonly snapshotNamePrefix: string;
  private readonly pvcNamespace: string;
  private readonly pvcStorageClass: string;
  private readonly pvcStorageSize: string;
  private readonly forwardedEnv: Record<string, string>;
  private readonly extraEnv: Record<string, string>;
  private readonly trustedOrgs: string | undefined;
  private readonly trustedUsers: string | undefined;
  private readonly gitlabTrustedGroups: string | undefined;
  private readonly gitlabTrustedUsers: string | undefined;
  private readonly gitlabBaseUrl: string | undefined;
  // Hosts a pr_opened URL may name: github.com, plus the GitLab instance.
  private readonly prUrlHosts: ReadonlySet<string>;

  constructor(opts: SandboxManagerOptions) {
    this.connectionConfig = new ConnectionConfig({
      domain: opts.domain,
      apiKey: opts.apiKey,
      // Route execd traffic (files, commands) through the management server
      // instead of direct sandbox host:port. Control-plane pod can reach
      // `domain` but not the sandbox's pod IP / node port.
      useServerProxy: true,
      requestTimeoutSeconds: opts.requestTimeoutSeconds,
    });
    this.baseImage = opts.baseImage;
    this.timeoutSeconds = opts.timeoutSeconds;
    this.resource = { cpu: opts.resourceCpu, memory: opts.resourceMemory };
    this.reposMountPath = opts.reposMountPath;
    this.sdkManager = SdkSandboxManager.create({ connectionConfig: this.connectionConfig });
    this.readyTimeoutSeconds = opts.readyTimeoutSeconds;
    this.reconcileFilesTimeoutMs = opts.reconcileFilesTimeoutMs;
    this.gitIdentity = opts.gitIdentity;
    this.gitlabGitIdentity = opts.gitlabGitIdentity;
    this.sandboxLabels = opts.sandboxLabels ?? {};
    this.labelCheckTimeoutMs = opts.labelCheckTimeoutMs ?? 30_000;
    this.labelCheckIntervalMs = opts.labelCheckIntervalMs ?? 1_000;
    this.sandboxRuntime = opts.sandboxRuntime;
    this.reposBaseVolume = opts.reposBaseVolume;
    this.docker = opts.docker ?? dockerClient;
    this.snapshotNamePrefix = opts.snapshotNamePrefix;
    this.pvcNamespace = opts.pvcNamespace;
    this.pvcStorageClass = opts.pvcStorageClass;
    this.pvcStorageSize = opts.pvcStorageSize;
    this.forwardedEnv = opts.forwardedEnv;
    this.extraEnv = opts.extraEnv ?? {};
    this.trustedOrgs = opts.trustedOrgs;
    this.trustedUsers = opts.trustedUsers;
    this.gitlabTrustedGroups = opts.gitlabTrustedGroups;
    this.gitlabTrustedUsers = opts.gitlabTrustedUsers;
    this.gitlabBaseUrl = opts.gitlabBaseUrl;
    this.prUrlHosts = prUrlHostsFor(opts.gitlabBaseUrl);
  }

  // Mint a per-task workspace volume: a PVC hydrated from the latest ready
  // VolumeSnapshot in `pvcNamespace` (k8s) or a copy of `reposBaseVolume`
  // (docker). Naming includes a random suffix so retries on the same task
  // don't collide with a still-Terminating PVC from a prior attempt. Throws if
  // the source is missing — a hard config / cluster-state error, not something
  // to silently mount-less around.
  private async mintPvcForTask(taskId: string): Promise<string> {
    const suffix = Math.random().toString(36).slice(2, 8);
    const pvcName = `devbox-pvc-${taskId}-${suffix}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    if (this.sandboxRuntime === "docker") {
      await this.docker.createVolumeFromBase({ name: pvcName, baseVolume: this.reposBaseVolume });
      return pvcName;
    }
    const snapshotName = await getLatestVolumeSnapshotName(
      this.pvcNamespace,
      this.snapshotNamePrefix,
    );
    if (!snapshotName) {
      throw new Error(
        `No readyToUse VolumeSnapshot found in namespace=${this.pvcNamespace}` +
          (this.snapshotNamePrefix ? ` with prefix=${this.snapshotNamePrefix}` : ""),
      );
    }
    await createPvcFromSnapshot({
      name: pvcName,
      namespace: this.pvcNamespace,
      snapshotName,
      storageClassName: this.pvcStorageClass,
      storageSize: this.pvcStorageSize,
    });
    return pvcName;
  }

  // Best-effort PVC teardown. Swallows 404 (already gone — concurrent kill,
  // GC, manual cleanup) but lets other errors bubble so callers can log them.
  private async tearDownPvc(pvcName: string): Promise<void> {
    if (this.sandboxRuntime === "docker") {
      // k8s defers a mounted PVC's delete until its pod is gone
      // (pvc-protection); docker refuses to remove a volume any container
      // still uses, so kill whatever sandbox is on it first. Covers a
      // Sandbox.create that threw after the server made the container.
      const containers = await this.docker.listContainersUsingVolume(pvcName);
      // Attempt the removal even if a kill fails: a kill that timed out
      // client-side may still have freed the volume.
      const kills = await Promise.allSettled(
        containers.flatMap((c) => (c.sandboxId ? [this.killSandbox(c.sandboxId)] : [])),
      );
      await this.docker.removeVolume(pvcName);
      const failed = kills.find((k) => k.status === "rejected");
      if (failed) throw failed.reason;
      return;
    }
    try {
      await deletePvc({ name: pvcName, namespace: this.pvcNamespace });
    } catch (err) {
      if (isK8sNotFoundError(err)) return;
      throw err;
    }
  }

  private buildVolumes(claimName: string | undefined): Volume[] {
    if (!claimName) return [];
    return [
      {
        name: "workspace",
        mountPath: this.reposMountPath,
        readOnly: false,
        pvc: { claimName },
      },
    ];
  }

  async createSandboxWithPvc(task: SandboxCreateParams): Promise<{
    sandboxId: string;
    // The freshly minted PVC name. Caller persists this on the task row for
    // forensics and adoption.
    pvcName: string;
  }> {
    const env = this.buildDaemonEnv(task.experimentalFlags);

    // Mint a fresh workspace volume and attach it to this sandbox only.
    const pvcName = await this.mintPvcForTask(task.taskId);

    let sandbox: Sandbox;
    try {
      sandbox = await Sandbox.create({
        connectionConfig: this.connectionConfig,
        image: this.baseImage,
        entrypoint: HARNESS_ENTRYPOINT,
        resource: this.resource,
        timeoutSeconds: this.timeoutSeconds,
        volumes: this.buildVolumes(pvcName),
        readyTimeoutSeconds: this.readyTimeoutSeconds,
        env,
        // Server-side tags — visible via listSandboxInfos. Keep these short;
        // the full task payload lives in the inbox file, not env.
        metadata: this.buildSandboxMetadata(task),
        // Create/connect must stay fast and resilient to transient execd
        // readiness lag. Follow-up file/command reads (status/summary/archive)
        // happen best-effort in monitor paths and tolerate failures.
        skipHealthCheck: true,
      });
    } catch (err) {
      // Sandbox.create failed: tear down the PVC we just minted. We never
      // delete PVCs on normal termination.
      await this.tearDownPvc(pvcName).catch((teardownErr) => {
        logger.error("pvc_leak: tearDownPvc failed after Sandbox.create error", {
          pvcName,
          taskId: task.taskId,
          message: teardownErr instanceof Error ? teardownErr.message : String(teardownErr),
        });
      });
      throw new SandboxCreateError(task.taskId, err);
    }
    this.handles.set(sandbox.id, sandbox);
    try {
      await this.checkPodLabels(task.taskId, sandbox.id, pvcName);
    } catch (err) {
      // The sandbox is already killed. The volume was minted for it alone.
      await this.tearDownPvc(pvcName).catch((teardownErr) => {
        logger.error("pvc_leak: tearDownPvc failed after the sandbox label check", {
          pvcName,
          taskId: task.taskId,
          message: teardownErr instanceof Error ? teardownErr.message : String(teardownErr),
        });
      });
      throw err;
    }
    return { sandboxId: sandbox.id, pvcName };
  }

  // Recreates a sandbox against an already-existing PVC — the post-reap /
  // post-PR-closed resume path. No minting: the PVC is the one the task was
  // first provisioned with (preserved through reaping) and is never deleted
  // here. Returns the sandbox id, adopted or created.
  //
  // PVC existence is probed EXPLICITLY (before the adoption lookup) ahead of
  // Sandbox.create: a missing PVC
  // does not fail Sandbox.create fast — the pod sits in `Pending` (volume
  // never binds) until the ready timeout (~300s) and the eventual error is a
  // timeout, not a 404. The probe surfaces a pruned PVC immediately as
  // PvcNotFoundError; the caller (runTask) lets it propagate to handleTaskError →
  // deadLetterWorkspaceMissing for the per-row dead-letter.
  //
  // A live sandbox already mounting this PVC is adopted instead of creating
  // another (see findSandboxOnPvc): the PVC is ReadWriteOnce, so a second
  // sandbox would fail Multi-Attach until the first one's TTL.
  async createSandboxFromExistingPvc(params: {
    taskId: string;
    externalId: string;
    source: string;
    pvcName: string;
    experimentalFlags?: string[];
  }): Promise<string> {
    // Probe and lookup failures (kubectl, RBAC, API server) are provisioning
    // failures like any other: retry budget, not a 1-strike fail. A pruned PVC
    // (NotFound) is the one definitive answer and keeps its own error.
    let exists: boolean;
    try {
      exists =
        this.sandboxRuntime === "docker"
          ? await this.docker.volumeExists(params.pvcName)
          : await pvcExists({ name: params.pvcName, namespace: this.pvcNamespace });
    } catch (err) {
      throw new SandboxCreateError(params.taskId, err);
    }
    if (!exists) throw new PvcNotFoundError(params.pvcName);

    // A CP pod that died mid-create, or a client that gave up before the server
    // did, leaves a sandbox no task row points at, sitting on this PVC. Reuse it.
    let existing: SandboxPod | null;
    try {
      existing = await this.findSandboxPodOnPvc(params.pvcName, params.taskId);
    } catch (err) {
      throw new SandboxCreateError(params.taskId, err);
    }
    if (existing) {
      // An adopted sandbox is held to the same rule as a new one. Its labels
      // came with the pod listing that found it, so this costs no call.
      const missing = this.missingLabels(existing.labels);
      if (missing.length > 0) {
        const err = new SandboxLabelsMissingError(params.taskId, existing.sandboxId, missing);
        await this.killUnlabelledSandbox(params.taskId, existing.sandboxId, err);
        throw err;
      }
      logger.warn("adopted the sandbox already mounting the PVC instead of creating", {
        taskId: params.taskId,
        pvcName: params.pvcName,
        sandboxId: existing.sandboxId,
      });
      return existing.sandboxId;
    }

    let sandbox: Sandbox;
    try {
      sandbox = await Sandbox.create({
        connectionConfig: this.connectionConfig,
        image: this.baseImage,
        entrypoint: HARNESS_ENTRYPOINT,
        resource: this.resource,
        timeoutSeconds: this.timeoutSeconds,
        volumes: this.buildVolumes(params.pvcName),
        readyTimeoutSeconds: this.readyTimeoutSeconds,
        env: this.buildDaemonEnv(params.experimentalFlags),
        metadata: this.buildSandboxMetadata({
          taskId: params.taskId,
          externalId: params.externalId,
          source: params.source,
        }),
        skipHealthCheck: true,
      });
    } catch (err) {
      throw new SandboxCreateError(params.taskId, err);
    }
    this.handles.set(sandbox.id, sandbox);
    // The task's volume is kept whatever this finds: it holds the task's work.
    await this.checkPodLabels(params.taskId, sandbox.id, params.pvcName);
    return sandbox.id;
  }

  // Whether sandboxes have labels to check: SANDBOX_LABELS is set, on
  // Kubernetes. The Docker runtime has no pods, and with no labels configured
  // (the bundled OpenSandbox, whose pod template sets them) nothing is looked up.
  private get checksLabels(): boolean {
    return this.sandboxRuntime === "k8s" && Object.keys(this.sandboxLabels).length > 0;
  }

  // The configured labels a pod does not carry with the configured value.
  private missingLabels(labels: Record<string, string> | undefined): string[] {
    if (!this.checksLabels) return [];
    return Object.entries(this.sandboxLabels)
      .filter(([key, value]) => labels?.[key] !== value)
      .map(([key, value]) => `${key}=${value}`);
  }

  // Confirms that a sandbox the control plane just created carries the
  // configured labels on its pod, and kills it when that cannot be shown.
  //
  // The NetworkPolicies that keep a sandbox to iron-proxy select pods by these
  // labels. They reach the pod only if the OpenSandbox server copies a
  // sandbox's metadata onto it, which its Kubernetes runtime does but its API
  // does not promise. So the labels are read back from the pod, found by the
  // volume it mounts and not by any label.
  //
  // The pod is created by OpenSandbox's controller a moment after the create
  // call returns, so it is looked for until `labelCheckTimeoutMs` has passed.
  // No task has been delivered to the sandbox yet: its inbox file is written
  // only after this returns. The pod can still run its idle harness for the
  // time this takes, so the check bounds how long an unlabelled pod lives; it
  // does not prevent one.
  //
  // Throws SandboxLabelsMissingError when the pod is there without the labels
  // (never retried), and SandboxCreateError when the pod cannot be found or
  // listed in time (retried like any provisioning failure, since that can be
  // the controller being slow). Either way the sandbox is killed first.
  private async checkPodLabels(taskId: string, sandboxId: string, pvcName: string): Promise<void> {
    if (!this.checksLabels) return;
    let failure: SandboxLabelsMissingError | SandboxCreateError;
    try {
      const deadline = Date.now() + this.labelCheckTimeoutMs;
      let pod: PvcPod | undefined;
      for (;;) {
        const pods = await listPodsUsingPvc({ namespace: this.pvcNamespace, pvcName });
        pod = pods.find((p) => p.sandboxId === sandboxId && !p.deleting);
        if (pod || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, this.labelCheckIntervalMs));
      }
      if (!pod) {
        throw new Error(
          `no pod of sandbox ${sandboxId} was listed on volume ${pvcName} within ` +
            `${this.labelCheckTimeoutMs} ms, so its labels could not be checked`,
        );
      }
      const missing = this.missingLabels(pod.labels);
      if (missing.length === 0) return;
      failure = new SandboxLabelsMissingError(taskId, sandboxId, missing);
    } catch (err) {
      failure = new SandboxCreateError(taskId, err);
    }
    await this.killUnlabelledSandbox(taskId, sandboxId, failure);
    throw failure;
  }

  // Kills a sandbox that failed the label check. A failed kill is logged and
  // never replaces `reason`: the caller throws that, and the sandbox still
  // ends at its timeout.
  private async killUnlabelledSandbox(
    taskId: string,
    sandboxId: string,
    reason: Error,
  ): Promise<void> {
    logger.error("killing a sandbox whose pod labels could not be confirmed", {
      taskId,
      sandboxId,
      message: reason.message,
    });
    await this.killSandbox(sandboxId).catch((killErr) => {
      logger.error("sandbox_leak: could not kill a sandbox that failed the label check", {
        taskId,
        sandboxId,
        message: killErr instanceof Error ? killErr.message : String(killErr),
      });
    });
  }

  // The sandbox whose pod mounts `pvcName`, or null. Keyed on the volume, not
  // the task tag: a re-delegation moves the task to a new PVC, and an old sandbox
  // that survived its kill still carries the task's id — only what is attached to
  // this workspace is safe to reuse. The tag is still required to match as a
  // guard against a mis-bound volume. The first non-terminal pod is taken,
  // confirmed alive against the lifecycle API; a Pending one is adopted as-is and
  // reconcile takes over once it is up.
  async findSandboxOnPvc(pvcName: string, taskId: string): Promise<string | null> {
    return (await this.findSandboxPodOnPvc(pvcName, taskId))?.sandboxId ?? null;
  }

  // The same, with the pod it was found by, whose labels the caller checks.
  private async findSandboxPodOnPvc(pvcName: string, taskId: string): Promise<SandboxPod | null> {
    const pods: PvcPod[] =
      this.sandboxRuntime === "docker"
        ? await this.docker.listContainersUsingVolume(pvcName)
        : await listPodsUsingPvc({ namespace: this.pvcNamespace, pvcName });
    const pod = pods.find(
      (p) => p.sandboxId !== null && !p.deleting && p.phase !== "Failed" && p.phase !== "Succeeded",
    );
    if (!pod?.sandboxId) return null;
    try {
      const info = await this.sdkManager.getSandboxInfo(pod.sandboxId);
      if (info.metadata?.task_id !== taskId) return null;
      return classifySandboxLiveness(info) === "alive"
        ? { ...pod, sandboxId: pod.sandboxId }
        : null;
    } catch (err) {
      if (SandboxManager.isNotFoundError(err)) return null;
      throw err;
    }
  }

  // True if the sandbox exists and is in a live state. A 404 (tombstoned id) →
  // false; any other error (transient 5xx) bubbles so the caller can defer.
  //
  // The lifecycle API alone is not enough: it can report a sandbox alive for
  // minutes after its pod Failed (see getSandboxPodStatus). So a sandbox it
  // calls alive is also checked against its pod, and a pod in a terminal phase
  // means not alive. An absent pod does not: a new sandbox's pod can be briefly
  // absent before it schedules. Nor does a pod that could not be read.
  async isSandboxAlive(sandboxId: string): Promise<boolean> {
    try {
      const info = await this.getSandboxInfo(sandboxId);
      if (classifySandboxLiveness(info) !== "alive") return false;
    } catch (err) {
      if (SandboxManager.isNotFoundError(err)) return false;
      throw err;
    }
    const pod = await this.getSandboxPodStatus(sandboxId);
    return !(pod?.exists && (pod.phase === "Failed" || pod.phase === "Succeeded"));
  }

  // OpenSandbox runs each sandbox as a single-replica workload, so the pod for
  // sandbox <id> is always "<id>-0", in the same namespace as the PVCs.
  private podNameForSandbox(sandboxId: string): string {
    return `${sandboxId}-0`;
  }

  // Inspect the backing k8s pod directly. The lifecycle API (getSandboxInfo) can
  // report a sandbox alive for minutes after its pod Failed / was GC'd, so a
  // reconcile stuck on Files-API 5xx uses this to fail fast on a terminal pod
  // instead of waiting out the files-unavailable window. Returns null when the
  // pod state can't be determined (kubectl/RBAC error) so the caller keeps its
  // existing time-based behaviour rather than acting on a guess.
  async getSandboxPodStatus(sandboxId: string): Promise<PodStatus | null> {
    try {
      if (this.sandboxRuntime === "docker") {
        return await this.docker.getSandboxContainerStatus(sandboxId);
      }
      return await getSandboxPodStatus({
        name: this.podNameForSandbox(sandboxId),
        namespace: this.pvcNamespace,
      });
    } catch (err) {
      logger.warn("getSandboxPodStatus failed; treating pod state as unknown", {
        sandboxId,
        message: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  // WORKSPACE is the only task-specific env; the daemon derives its .harness dir
  // and all paths under it from this. The entrypoint unconditionally exec's
  // the daemon, which reads everything else (description, agent session id,
  // etc.) from the inbox file payload. Shared by both create paths.
  private buildDaemonEnv(experimentalFlags: string[] = []): Record<string, string> {
    const env: Record<string, string> = {
      // First: every name below it wins. parseSandboxExtraEnv already refuses
      // the names the control plane sets, so this order only guards a caller
      // that skipped it.
      ...this.extraEnv,
      WORKSPACE,
      ...this.forwardedEnv,
    };
    // Trust comes only from the control plane's own GITHUB_TRUSTED_* settings,
    // never from stray HARNESS_TRUSTED_ORGS/USERS in its env: the
    // sandbox must not trust more than the control plane validated.
    delete env.HARNESS_TRUSTED_ORGS;
    delete env.HARNESS_TRUSTED_USERS;
    if (this.trustedOrgs !== undefined) {
      env.HARNESS_TRUSTED_ORGS = this.trustedOrgs;
    }
    if (this.trustedUsers !== undefined) {
      env.HARNESS_TRUSTED_USERS = this.trustedUsers;
    }
    // Never from forwardedEnv: the sandbox learns the GitLab instance and its
    // trust lists only from the control plane's validated settings.
    delete env.GITLAB_BASE_URL;
    delete env.HARNESS_GITLAB_TRUSTED_GROUPS;
    delete env.HARNESS_GITLAB_TRUSTED_USERS;
    if (this.gitlabBaseUrl !== undefined) env.GITLAB_BASE_URL = this.gitlabBaseUrl;
    if (this.gitlabTrustedGroups !== undefined) {
      env.HARNESS_GITLAB_TRUSTED_GROUPS = this.gitlabTrustedGroups;
    }
    if (this.gitlabTrustedUsers !== undefined) {
      env.HARNESS_GITLAB_TRUSTED_USERS = this.gitlabTrustedUsers;
    }
    if (this.sandboxRuntime === "k8s") Object.assign(env, K8S_EGRESS_ENV);
    if (this.gitIdentity) {
      const { name, email } = this.gitIdentity;
      env.GIT_AUTHOR_NAME = name;
      env.GIT_AUTHOR_EMAIL = email;
      env.GIT_COMMITTER_NAME = name;
      env.GIT_COMMITTER_EMAIL = email;
    }
    // Only from the control plane's own setting, like the trust lists.
    delete env.HARNESS_GITLAB_GIT_NAME;
    delete env.HARNESS_GITLAB_GIT_EMAIL;
    if (this.gitlabGitIdentity) {
      env.HARNESS_GITLAB_GIT_NAME = this.gitlabGitIdentity.name;
      env.HARNESS_GITLAB_GIT_EMAIL = this.gitlabGitIdentity.email;
    }
    // Security mode is per task: only the flags below may set it.
    delete env.HARNESS_EXP_SECURITY;
    for (const flag of experimentalFlags) {
      const key = experimentalEnvName(flag);
      if (!key) continue;
      env[key] = "true";
    }
    return env;
  }

  // Server-side metadata tags — visible via listSandboxInfos. Shared by both
  // create paths. The deployment's labels come first, so the control plane's
  // own three tags can never be replaced by them.
  private buildSandboxMetadata(params: {
    taskId: string;
    externalId: string;
    source: string;
  }): Record<string, string> {
    return {
      ...this.sandboxLabels,
      task_id: params.taskId,
      external_id: params.externalId,
      source: params.source,
    };
  }

  // Public attach — used on cross-pod takeover when `task.sandbox_id` is set.
  // Throws on 404 so caller can mark the task failed with sandbox_not_found.
  async attachSandbox(sandboxId: string): Promise<Sandbox> {
    const sandbox = await Sandbox.connect({
      connectionConfig: this.connectionConfig,
      sandboxId,
      // See create-path note. Also relevant here because an adopted sandbox
      // may be mid-shutdown / Error — default health check would throw and
      // we'd treat it as attach-failure, when we actually want getInfo() to
      // decide state.
      skipHealthCheck: true,
    });
    this.handles.set(sandboxId, sandbox);
    return sandbox;
  }

  // Monitor-loop read path. Lazy-attaches on map miss (first tick after
  // takeover), then reuses the cached handle. On 404 from the server we evict
  // the stale handle so the next caller can re-attach cleanly (future phases
  // may resurrect a sandbox id via pause/resume semantics).
  async getSandboxInfo(sandboxId: string): Promise<SandboxInfo> {
    let sandbox = this.handles.get(sandboxId);
    if (!sandbox) {
      sandbox = await this.attachSandbox(sandboxId);
    }
    try {
      return await sandbox.getInfo();
    } catch (err) {
      if (SandboxManager.isNotFoundError(err)) {
        this.handles.delete(sandboxId);
      }
      throw err;
    }
  }

  // Normal-close cleanup: drop client-side resources only. PVCs outlive their
  // sandbox by default — use `closeSandboxAndDeletePvc` when the caller knows
  // the PVC has no future and was minted by us.
  async closeSandbox(sandboxId: string): Promise<void> {
    const sandbox = this.handles.get(sandboxId);
    this.handles.delete(sandboxId);
    if (sandbox) {
      await sandbox.close();
    }
  }

  // Lost-ownership cleanup: close the sandbox AND tear down its PVC. Every
  // PVC is minted per task, so adoption paths can call this with `pvcName`
  // read from the task row.
  async closeSandboxAndDeletePvc(sandboxId: string, pvcName: string): Promise<void> {
    await this.closeSandbox(sandboxId);
    await this.tearDownPvc(pvcName);
  }

  // Force path: tell the server to terminate. Works without a local handle
  // (orphan sweep) by falling back to the admin manager. PVC is preserved —
  // see closeSandbox note.
  async killSandbox(sandboxId: string): Promise<void> {
    const sandbox = this.handles.get(sandboxId);
    this.handles.delete(sandboxId);
    try {
      if (sandbox) {
        await sandbox.kill();
        await sandbox.close().catch(() => {});
      } else {
        await this.sdkManager.killSandbox(sandboxId);
      }
    } catch (err) {
      if (SandboxManager.isNotFoundError(err)) return;
      throw err;
    }
  }

  // Admin listing — returns all sandboxes known to the server, across pods.
  async listSandboxInfos(): Promise<SandboxInfo[]> {
    const resp = await this.sdkManager.listSandboxInfos();
    return resp.items;
  }

  // Reads a file from /workspace/.harness/ inside the sandbox via the Files API.
  // Returns null if the file is missing (harness hasn't written it yet, or never
  // will). Any other error bubbles so the caller can distinguish transient
  // failures (network, execd not ready) from the definitive not-found case.
  async readHarnessFile(sandboxId: string, relPath: string): Promise<string | null> {
    const sandbox = this.handles.get(sandboxId) ?? (await this.attachSandbox(sandboxId));
    try {
      return await this.withFilesTimeout(
        sandbox.files.readFile(`${HARNESS_DIR}/${relPath}`),
        sandboxId,
      );
    } catch (err) {
      // A definitive "file not present" (ENOENT-style message) is unambiguously a
      // missing FILE — the harness hasn't written it yet (e.g. events.jsonl before
      // the daemon's first event) — so return null ("no content yet").
      //
      // A bare 404, by contrast, is the SAME signal the SDK returns for a GONE
      // SANDBOX (the execd proxy route reports a missing file and a missing sandbox
      // identically). The lifecycle API (getSandboxInfo) checked upstream in
      // reconcileOne can LAG — reporting a sandbox alive for minutes after its pod
      // died — so swallowing the 404 here would let a sandbox that dies mid-run
      // reconcile "cleanly" (no events) forever. So DON'T swallow it: let it raise,
      // and assessReconcileError reads the authoritative k8s pod to classify
      // (absent/terminal → retry/fail; still-Running → log-only). The cost is that a
      // not-yet-written events.jsonl returning a 404 during warm-up logs a reconcile
      // error + one pod read per tick until the first event — it never fails a
      // healthy task (the pod is Running).
      if (SandboxManager.isFileNotFoundError(err)) {
        return null;
      }
      logger.debug("readHarnessFile failed", {
        sandboxId,
        relPath,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  // Bounds a single Files-API call to reconcileFilesTimeoutMs, independent of
  // the SDK's own requestTimeoutSeconds (deliberately long for sandbox
  // creation/PVC restore). The SDK exposes no per-call abort for files.* (only
  // commands.run takes a signal), so the underlying call isn't cancelled on
  // timeout — it keeps running and settles later against the `.then` below,
  // which is already attached and swallows it; the caller here has moved on
  // and treated this as a transient failure (see isTransientSandboxError).
  private withFilesTimeout<T>(promise: Promise<T>, sandboxId: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new SandboxFilesTimeoutError(sandboxId, this.reconcileFilesTimeoutMs));
      }, this.reconcileFilesTimeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  // Writes a file under /workspace/.harness/ inside the sandbox via the Files
  // API. Mirrors readHarnessFile error handling — sandbox-gone (404) evicts
  // the cached handle and bubbles; other errors bubble unchanged.
  async writeHarnessFile(sandboxId: string, relPath: string, content: string): Promise<void> {
    const sandbox = this.handles.get(sandboxId) ?? (await this.attachSandbox(sandboxId));
    const path = `${HARNESS_DIR}/${relPath}`;
    try {
      await this.withFilesTimeout(sandbox.files.writeFiles([{ path, data: content }]), sandboxId);
    } catch (err) {
      if (SandboxManager.isNotFoundError(err)) {
        this.handles.delete(sandboxId);
      }
      logger.debug("writeHarnessFile failed", {
        sandboxId,
        path,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  // Runs a shell command inside the sandbox and returns the collected
  // execution object (stdout/stderr chunks + exitCode).
  async runCommand(
    sandboxId: string,
    command: string,
    timeoutSeconds = 60,
  ): Promise<CommandExecution> {
    const sandbox = this.handles.get(sandboxId) ?? (await this.attachSandbox(sandboxId));
    try {
      return await sandbox.commands.run(command, { timeoutSeconds });
    } catch (err) {
      if (SandboxManager.isNotFoundError(err)) {
        this.handles.delete(sandboxId);
      }
      throw err;
    }
  }

  // Returns CP-facing events from events.jsonl with seq > sinceSeq, in file
  // order. Bad lines are quarantined (warn + drop) rather than thrown — an
  // exception here would block cursor advance and re-fire the same line.
  //
  // The whole file is read on every poll, so two kinds of line are passed over
  // without a warning. A line at or below the cursor was looked at on an
  // earlier poll, and was reported then if it was bad. And the harness keeps a
  // few events in this file for its own use (HARNESS_INTERNAL_EVENT_TYPES),
  // which are not bad lines. Without both, each such line was warned about
  // again on every poll for as long as the sandbox lived.
  async readEvents(sandboxId: string, sinceSeq: number): Promise<HarnessEvent[]> {
    const raw = await this.readHarnessFile(sandboxId, "events.jsonl");
    if (!raw) return [];

    const lines = raw.split("\n");
    const events: HarnessEvent[] = [];
    for (let i = 0; i < lines.length; i++) {
      const trimmed = (lines[i] ?? "").trim();
      if (!trimmed) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        logger.warn("readEvents: skipping unparseable events.jsonl line", {
          sandboxId,
          lineIndex: i,
        });
        continue;
      }

      if (isObject(parsed)) {
        const { seq, type } = parsed;
        if (typeof seq === "number" && Number.isSafeInteger(seq) && seq <= sinceSeq) continue;
        if (typeof type === "string" && HARNESS_INTERNAL_EVENT_TYPES.has(type)) continue;
      }

      const event = validateHarnessEvent(parsed, this.prUrlHosts);
      if (!event) {
        logger.warn("readEvents: dropping malformed events.jsonl event", {
          sandboxId,
          lineIndex: i,
          eventType: isObject(parsed) ? parsed.type : undefined,
        });
        continue;
      }
      if (event.seq > sinceSeq) events.push(event);
    }
    return events;
  }

  // Reads raw bytes from an absolute sandbox path. Returns null on a 404 (the
  // file is not there). Throws for other transport failures.
  async readBytesFromSandbox(sandboxId: string, absPath: string): Promise<Uint8Array | null> {
    const sandbox = this.handles.get(sandboxId) ?? (await this.attachSandbox(sandboxId));
    try {
      return await sandbox.files.readBytes(absPath);
    } catch (err) {
      // A 404 from the Files API is a missing file, not a missing sandbox —
      // see readHarnessFile. Return null; sandbox liveness is verified
      // separately via the lifecycle API.
      if (SandboxManager.isFileNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  // Runs the harness's archive command and returns the produced tar.gz bytes
  // unchanged. What goes into the archive is owned by the harness CLI, not here.
  async extractArchive(sandboxId: string): Promise<Uint8Array | null> {
    const archivePath = `/tmp/archive-${crypto.randomUUID()}.tar.gz`;
    const exec = await this.runCommand(
      sandboxId,
      `harness archive --out ${archivePath} --override`,
      60,
    );
    if (exec.exitCode !== 0) {
      logger.warn("harness archive failed", {
        sandboxId,
        exitCode: exec.exitCode ?? null,
        stderr: formatExecutionTail(exec) || undefined,
      });
      return null;
    }

    const bytes = await this.readBytesFromSandbox(sandboxId, archivePath);
    if (!bytes) {
      logger.warn("archive file missing after harness archive succeeded", {
        sandboxId,
        archivePath,
      });
    }
    return bytes;
  }

  // Narrow check — 404 only. The SDK has other codes (e.g. INVALID_ARGUMENT)
  // that may also indicate a tombstoned id; extend this mapping when real
  // traffic surfaces them rather than guessing upfront.
  // Whether something is listening on `port` inside the sandbox. A live
  // sandbox says nothing about that: a server in it may still be starting.
  //
  // It asks the OpenSandbox server's /proxy/{port} route, which dials the
  // port. (/endpoints/{port} only reports that the sandbox has an address.)
  // - A 404 or 502 that is the proxy's own error means the dial failed: not
  //   serving.
  // - Any other status, a 404 or 502 from the service itself included, means
  //   the dial reached it: serving.
  //
  // A plain fetch with AbortSignal.timeout, not the SDK's: on a timeout this
  // rejects with a TimeoutError the caller can tell from a server it could
  // not reach. Both errors are thrown, for the caller to tell apart.
  //
  // This does not lengthen the sandbox's lifetime. The server can renew a
  // sandbox on such a call, and that is off in the config the chart ships
  // (renew_intent), so a preview ends when its sandbox's lifetime does.
  async isPortServing(sandboxId: string, port: number): Promise<boolean> {
    const url = `${this.connectionConfig.getBaseUrl()}/sandboxes/${encodeURIComponent(
      sandboxId,
    )}/proxy/${port}/`;
    const res = await fetch(url, {
      method: "GET",
      headers: this.connectionConfig.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(PORT_PROBE_TIMEOUT_MS),
    });
    if (res.status !== 404 && res.status !== 502) {
      // Something answered. Its body is not read: let the connection go.
      await res.body?.cancel().catch(() => {});
      return true;
    }
    const body = await res.text().catch(() => "");
    return !isProxyConnectError(res.status, body);
  }

  static isNotFoundError(err: unknown): boolean {
    if (err instanceof SandboxApiException) {
      return err.statusCode === 404;
    }
    return false;
  }

  // Secondary, message-based detection of "file doesn't exist" — for a Files
  // API that reports a missing file with something other than a bare 404 (the
  // readHarnessFile / readBytesFromSandbox callers already map a 404 to null).
  // Best-effort: the SDK exposes no typed code for this.
  // TODO: replace with a typed check once the SDK exposes a dedicated code.
  static isFileNotFoundError(err: unknown): boolean {
    if (err instanceof Error) {
      return /no such file|file not found|does not exist|ENOENT/i.test(err.message);
    }
    return false;
  }

  // A transient server-side error from the sandbox proxy — almost always
  // execd still warming up right after create (skipHealthCheck lets
  // Sandbox.create return before execd serves the Files API). The caller
  // should defer and retry, not fail the task. 502/503/504, or our own
  // withFilesTimeout bailing on a hung call (same warm-up symptom, just
  // caught client-side before the upstream ever answers).
  static isTransientSandboxError(err: unknown): boolean {
    if (err instanceof SandboxApiException) {
      return err.statusCode === 502 || err.statusCode === 503 || err.statusCode === 504;
    }
    return err instanceof SandboxFilesTimeoutError;
  }
}

// Sandbox state we care about for liveness. With the harness in always-on
// daemon mode, a Terminated state always means the daemon died unexpectedly.
// Used by SandboxManager.isSandboxAlive, together with the pod's phase. (The
// reconcile loop derives liveness from the k8s pod status via
// getSandboxPodStatus, not from this lifecycle-API classification.)
export function classifySandboxLiveness(info: SandboxInfo): "alive" | "crashed" | "expired" {
  const now = Date.now();
  if (info.expiresAt instanceof Date && info.expiresAt.getTime() <= now) return "expired";
  const state = info.status?.state;
  const reason = info.status?.reason;
  if (state === "Failed" || state === "Error") return "crashed";
  if ((state === "Terminated" || state === "Deleted") && reason === "CONTAINER_EXITED_ERROR") {
    return "crashed";
  }
  if (state === "Terminated" || state === "Deleted") return "crashed";
  return "alive";
}

// ──────────────────── events.jsonl validation ────────────────────

// Length caps for sandbox-supplied free-text bodies. Sandbox is an untrusted
// producer — unbounded text would be relayed verbatim. Errors are short by
// nature; thought / action / response carry plan markdown + completion
// summaries that can legitimately run long, so they get the wider cap. So does
// an error the harness marks with `completion_message: true`: a failed run's
// completion message, with each repo's summary and review findings.
const MAX_AGENT_ERROR_LEN = 2000;
const MAX_AGENT_BODY_LEN = 60000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

// Postgres rejects NUL and unpaired surrogates in text and jsonb, and every
// event is stored in task_events: one such event would fail its cursor advance
// on every tick, after its message was already sent. Strings are made storable.
function storable(v: string): string {
  return v.replaceAll("\u0000", "").toWellFormed();
}

// storable() for every string inside a parsed JSON value.
const PREVIEW_INBOX_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function storableDeep(v: unknown): unknown {
  if (typeof v === "string") return storable(v);
  if (Array.isArray(v)) return v.map(storableDeep);
  if (isObject(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [storable(k), storableDeep(x)]));
  }
  return v;
}

// A cut can split a surrogate pair, so the capped text is made storable again.
function capString(v: unknown, maxLen: number): string | undefined {
  if (typeof v !== "string") return undefined;
  return v.length > maxLen ? storable(`${v.slice(0, maxLen)}…`) : v;
}

export const GITHUB_PR_HOSTS: ReadonlySet<string> = new Set(["github.com"]);

// The hosts a pr_opened URL may name: github.com, plus the configured GitLab
// instance's host (a merge request's web_url lives there).
export function prUrlHostsFor(gitlabBaseUrl: string | undefined): ReadonlySet<string> {
  if (!gitlabBaseUrl) return GITHUB_PR_HOSTS;
  return new Set([...GITHUB_PR_HOSTS, new URL(gitlabBaseUrl).hostname]);
}

// A `pr_url` is rendered into a Linear comment and persisted to tasks.pr_urls
// (which the webhook lookups key off). Only a well-formed https URL on a known
// code host is accepted; anything else is dropped. https only: gitlab.baseUrl
// is https only, and the harness's merge request parser recognises nothing else.
function isCodeHostPrUrl(v: unknown, hosts: ReadonlySet<string>): v is string {
  if (typeof v !== "string") return false;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return false;
  }
  return url.protocol === "https:" && hosts.has(url.hostname);
}

const PORT_PROBE_TIMEOUT_MS = 2500;

// Whether a 404 or 502 from the server's /proxy/{port} route is the proxy's
// own error, and not a status the service in the sandbox returned.
//
// The server answers its own errors as {code, message}. Two things mark one:
// - a code under KUBERNETES::, SANDBOX:: or DOCKER::, such as "the sandbox
//   has no address yet" or "no such sandbox";
// - the message "Could not connect to the backend sandbox", which is how a
//   refused connection comes back.
// The server's default code for any other error is deliberately not matched:
// a service's own 502 wrapped that way would read as "not serving" for ever.
// A body that is not JSON is the service's own: serving.
export function isProxyConnectError(status: number, body: string): boolean {
  if (status !== 404 && status !== 502) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isObject(parsed)) return false;
  const { code, message } = parsed;
  if (
    typeof code === "string" &&
    (code.startsWith("KUBERNETES::") || code.startsWith("SANDBOX::") || code.startsWith("DOCKER::"))
  ) {
    return true;
  }
  return (
    typeof message === "string" && message.includes("Could not connect to the backend sandbox")
  );
}

// Event types the harness writes to events.jsonl for itself and reads back
// later: when a follow-up agent finished (harness/src/harness/followup.py), and
// the repo heads and the completion mark of the knowledge distillation after a
// code round (harness/src/harness/distillation.py). The control plane has no
// use for them. Keep this list in step with those two files; a test checks
// the names against them, and the control-plane workflow runs when they change.
export const HARNESS_INTERNAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "followup_agent_finished",
  "post_code_round_repo_heads",
  "post_code_round_distillation_completed",
]);

// Runtime discriminated-union shape check for one parsed events.jsonl line.
// Returns a typed HarnessEvent on success, or null when the object does not
// match any known event shape — the caller quarantines a null result.
export function validateHarnessEvent(
  raw: unknown,
  prUrlHosts: ReadonlySet<string> = GITHUB_PR_HOSTS,
): HarnessEvent | null {
  if (!isObject(raw)) return null;
  const parsed = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k, typeof v === "string" ? storable(v) : v]),
  );
  // seq must be a non-negative safe integer — guards against floats, NaN,
  // Infinity, and values past 2^53-1.
  if (typeof parsed.seq !== "number" || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) {
    return null;
  }
  if (typeof parsed.type !== "string") return null;
  const ts = typeof parsed.ts === "string" ? parsed.ts : "";

  switch (parsed.type) {
    // All four generic agent emits share one shape: { inbox_id, target_id,
    // body }. target_id is always present (assignment: Linear session id; comment:
    // GH comment id; review: a per-item target_id). Body is the user-facing
    // free text — length-capped, same as the structural `error` fields.
    case "agent_thought":
    case "agent_action":
    case "agent_response":
    case "agent_error": {
      if (!isNonEmptyString(parsed.inbox_id)) return null;
      if (!isNonEmptyString(parsed.target_id)) return null;
      if (typeof parsed.body !== "string") return null;
      const maxLen =
        parsed.type === "agent_error" && parsed.completion_message !== true
          ? MAX_AGENT_ERROR_LEN
          : MAX_AGENT_BODY_LEN;
      return {
        seq: parsed.seq,
        ts,
        type: parsed.type,
        inbox_id: parsed.inbox_id,
        target_id: parsed.target_id,
        body: capString(parsed.body, maxLen) ?? "",
        // Kept only when exactly `true`; the dispatcher labels on it.
        ...(parsed.type === "agent_error" && parsed.retryable_assignment_failure === true
          ? { retryable_assignment_failure: true }
          : {}),
      };
    }

    case "pr_opened": {
      if (!isNonEmptyString(parsed.inbox_id)) return null;
      if (typeof parsed.repo !== "string") return null;
      // pr_url must be a well-formed URL on a known code host — it is both
      // persisted and rendered. A malformed value drops the whole event.
      if (!isCodeHostPrUrl(parsed.pr_url, prUrlHosts)) return null;
      if (typeof parsed.branch !== "string") return null;
      if (typeof parsed.commit_sha !== "string") return null;
      return {
        seq: parsed.seq,
        ts,
        type: "pr_opened",
        inbox_id: parsed.inbox_id,
        repo: parsed.repo,
        pr_url: parsed.pr_url,
        branch: parsed.branch,
        commit_sha: parsed.commit_sha,
      };
    }

    case "completed": {
      // Bare terminal marker — `status` is optional (only assignment rounds carry
      // one; comment/review don't). When present it must be one of the four
      // known values; missing or other → drop the field (forensic-only) but
      // accept the event.
      if (!isNonEmptyString(parsed.inbox_id)) return null;
      const rawStatus = parsed.status;
      const status =
        rawStatus === "completed" ||
        rawStatus === "partial_failure" ||
        rawStatus === "no_action" ||
        rawStatus === "failed"
          ? rawStatus
          : undefined;
      return {
        seq: parsed.seq,
        ts,
        type: "completed",
        inbox_id: parsed.inbox_id,
        ...(status !== undefined ? { status } : {}),
      };
    }

    case "preview_ready": {
      // inbox_id is optional: a sandbox may report outside any round. It is
      // a plugin's input, and the dispatcher looks it up in a uuid column:
      // anything that is not a UUID would make that query throw on every
      // tick and stop the task. Such an id is left out, and the report is
      // kept as one made outside any round.
      const inboxId =
        typeof parsed.inbox_id === "string" && PREVIEW_INBOX_ID_RE.test(parsed.inbox_id)
          ? parsed.inbox_id
          : undefined;
      // Checked first: the check reads only the fields it knows, at a fixed
      // depth, so what it returns is safe to walk. A manifest nested
      // thousands of levels deep would overflow the stack in storableDeep.
      // Then its strings are made storable: it goes into jsonb.
      const checked = parsePreviewManifest(parsed.manifest);
      if (!checked) return null;
      const manifest = storableDeep(checked) as typeof checked;
      return {
        seq: parsed.seq,
        ts,
        type: "preview_ready",
        ...(inboxId !== undefined ? { inbox_id: inboxId } : {}),
        manifest,
      };
    }

    default:
      return null;
  }
}

function formatExecutionTail(exec: CommandExecution): string {
  const stderr = exec.logs.stderr
    .map((entry) => entry.text)
    .join("")
    .trim();
  if (!stderr) return "";
  return ` stderr=${stderr.slice(0, 200)}`;
}
