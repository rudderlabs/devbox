import { beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { PvcPod } from "../../clients/k8s";
import {
  PvcNotFoundError,
  SandboxCreateError,
  SandboxFilesTimeoutError,
  SandboxLabelsMissingError,
} from "../../errors";
import type { HarnessEvent } from "../../types/harnessEvent";

// k8s client — track calls so we can assert tear-down behavior.
const createPvcFromSnapshot = mock(() => Promise.resolve());
const deletePvc = mock(() => Promise.resolve());
const getLatestVolumeSnapshotName = mock(() =>
  Promise.resolve("repos-2026-04-27" as string | null),
);
const isK8sNotFoundError = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  "code" in err &&
  (err as { code?: number }).code === 404;

const pvcExists = mock(() => Promise.resolve(true));
type PvcPodStub = {
  sandboxId: string | null;
  phase?: string;
  deleting?: boolean;
  labels?: Record<string, string>;
};
const listPodsUsingPvc = mock((_opts: { namespace: string; pvcName: string }) =>
  Promise.resolve([] as PvcPodStub[]),
);
const getSandboxPodStatus = mock(() =>
  Promise.resolve({ exists: true, oomKilled: false } as {
    exists: boolean;
    phase?: string;
    oomKilled: boolean;
  }),
);
mock.module("../../clients/k8s", () => ({
  createPvcFromSnapshot,
  deletePvc,
  pvcExists,
  listPodsUsingPvc,
  getLatestVolumeSnapshotName,
  isK8sNotFoundError,
  getSandboxPodStatus,
  patchSecret: mock(() => Promise.resolve()),
}));

// docker client — the SANDBOX_RUNTIME=docker backend, injected via the
// `docker` option (no mock.module, so nothing leaks into the client's tests).
const createVolumeFromBase = mock((_opts: { name: string; baseVolume: string }) =>
  Promise.resolve(),
);
const removeVolume = mock((_name: string) => Promise.resolve());
const volumeExists = mock((_name: string) => Promise.resolve(true));
const listContainersUsingVolume = mock((_name: string) => Promise.resolve([] as PvcPod[]));
const getSandboxContainerStatus = mock((_sandboxId: string) =>
  Promise.resolve({ exists: true, phase: "Running", oomKilled: false }),
);
const fakeDocker = {
  createVolumeFromBase,
  removeVolume,
  volumeExists,
  listContainersUsingVolume,
  getSandboxContainerStatus,
};

// opensandbox SDK — Sandbox.create is the only path we exercise here.
// SdkSandboxManager.create returns an instance with listSandboxInfos / killSandbox;
// we don't hit those in these tests but the ctor calls .create().
const commandRun = mock(() =>
  Promise.resolve({
    exitCode: 0,
    logs: { stdout: [] as { text: string }[], stderr: [] as { text: string }[] },
    result: [],
  }),
);
const readBytes = mock(() => Promise.resolve(new Uint8Array([1, 2, 3])));
const sandboxCreate = mock(() =>
  Promise.resolve({
    id: "sbx-1",
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    commands: { run: commandRun },
    files: { readBytes, readFile: () => Promise.resolve(""), writeFiles: () => Promise.resolve() },
  }),
);
const sandboxConnect = mock((_opts: { sandboxId: string }) =>
  Promise.resolve({
    id: "sbx-1",
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    commands: { run: commandRun },
    files: { readBytes, readFile: () => Promise.resolve(""), writeFiles: () => Promise.resolve() },
  }),
);
type SandboxInfoStub = {
  id?: string;
  metadata?: Record<string, string>;
  status?: { state: string };
  createdAt?: Date;
  expiresAt?: Date | null;
};
type ListStub = {
  items: SandboxInfoStub[];
  pagination?: { hasNextPage: boolean; totalItems: number };
};
const sdkManagerInstance = {
  listSandboxInfos: mock(
    (_filter?: { metadata?: Record<string, string>; page?: number; pageSize?: number }) =>
      Promise.resolve({ items: [] } as ListStub),
  ),
  killSandbox: mock((_id: string) => Promise.resolve()),
  getSandboxInfo: mock((_id: string) =>
    Promise.resolve({
      status: { state: "Running" },
      expiresAt: null,
      metadata: { task_id: "task-1" },
    } as SandboxInfoStub),
  ),
};

mock.module("@alibaba-group/opensandbox", () => ({
  // Mirror the real ConnectionConfig surface: getBaseUrl()
  // ({proto}://{domain}/v1) and headers. Bun mock.module is process-global — keep
  // this shape complete so sibling suites that touch it don't break.
  ConnectionConfig: class {
    domain: string;
    headers: Record<string, string> = {};
    constructor(opts: { domain: string }) {
      this.domain = opts.domain;
    }
    getBaseUrl(): string {
      return `http://${this.domain}/v1`;
    }
  },
  Sandbox: { create: sandboxCreate, connect: sandboxConnect },
  // Mirror real SDK signature: constructor(opts: { statusCode, message? }).
  // Bun mock.module is process-global; a mismatched signature here leaks
  // into other test files that construct SandboxApiException via the real
  // shape (e.g. taskProcessor.service.test.ts).
  SandboxApiException: class extends Error {
    statusCode: number;
    constructor(opts: { statusCode: number; message?: string } = { statusCode: 500 }) {
      super(opts.message ?? "");
      this.statusCode = opts.statusCode;
    }
  },
  SandboxManager: { create: () => sdkManagerInstance },
}));

const { SandboxManager, K8S_EGRESS_ENV, isProxyConnectError, HARNESS_INTERNAL_EVENT_TYPES } =
  await import("../sandboxManager.service");
const { logger } = await import("../../logger");
const { pickForwardedEnv } = await import("../../forwardedEnv");
const { sandboxExtraEnvNameError } = await import("../../sandboxConfig");

const baseOpts = {
  domain: "localhost:7000",
  sandboxRuntime: "k8s" as const,
  reposBaseVolume: "devbox-repos",
  baseImage: "devbox-dev:local",
  resourceCpu: "2",
  resourceMemory: "24Gi",
  timeoutSeconds: 1200,
  reposMountPath: "/workspace",
  requestTimeoutSeconds: 300,
  readyTimeoutSeconds: 300,
  reconcileFilesTimeoutMs: 20_000,
  forwardedEnv: {},
  pvcNamespace: "opensandbox",
  pvcStorageClass: "ebs-sc",
  pvcStorageSize: "15Gi",
  snapshotNamePrefix: "repos-",
};

const taskParams = {
  taskId: "task-1",
  externalId: "issue-1",
  source: "linear",
  metadata: {},
};

describe("SandboxManager", () => {
  beforeEach(() => {
    createPvcFromSnapshot.mockReset();
    createPvcFromSnapshot.mockImplementation(() => Promise.resolve());
    deletePvc.mockReset();
    deletePvc.mockImplementation(() => Promise.resolve());
    getLatestVolumeSnapshotName.mockReset();
    getLatestVolumeSnapshotName.mockImplementation(() => Promise.resolve("repos-2026-04-27"));
    sandboxCreate.mockReset();
    sandboxCreate.mockImplementation(() =>
      Promise.resolve({
        id: "sbx-1",
        close: () => Promise.resolve(),
        kill: () => Promise.resolve(),
        commands: { run: commandRun },
        files: {
          readBytes,
          readFile: () => Promise.resolve(""),
          writeFiles: () => Promise.resolve(),
        },
      }),
    );
    commandRun.mockReset();
    commandRun.mockImplementation(() =>
      Promise.resolve({ exitCode: 0, logs: { stdout: [], stderr: [] }, result: [] }),
    );
    readBytes.mockReset();
    readBytes.mockImplementation(() => Promise.resolve(new Uint8Array([1, 2, 3])));
    pvcExists.mockReset();
    pvcExists.mockImplementation(() => Promise.resolve(true));
    createVolumeFromBase.mockReset();
    createVolumeFromBase.mockImplementation(() => Promise.resolve());
    removeVolume.mockReset();
    removeVolume.mockImplementation(() => Promise.resolve());
    volumeExists.mockReset();
    volumeExists.mockImplementation(() => Promise.resolve(true));
    listContainersUsingVolume.mockReset();
    listContainersUsingVolume.mockImplementation(() => Promise.resolve([]));
    getSandboxContainerStatus.mockReset();
    getSandboxContainerStatus.mockImplementation(() =>
      Promise.resolve({ exists: true, phase: "Running", oomKilled: false }),
    );
    listPodsUsingPvc.mockReset();
    listPodsUsingPvc.mockImplementation(() => Promise.resolve([]));
    getSandboxPodStatus.mockReset();
    getSandboxPodStatus.mockImplementation(() =>
      Promise.resolve({ exists: true, oomKilled: false }),
    );
    sdkManagerInstance.getSandboxInfo.mockReset();
    sdkManagerInstance.getSandboxInfo.mockImplementation(() =>
      Promise.resolve({
        status: { state: "Running" },
        expiresAt: null,
        metadata: { task_id: "task-1" },
      }),
    );

    // sdkManagerInstance is reachable through the process-global SDK mock.module;
    // reset here so no suite leaves a rejecting list/kill behind for later files.
    sdkManagerInstance.listSandboxInfos.mockReset();
    sdkManagerInstance.listSandboxInfos.mockImplementation(() => Promise.resolve({ items: [] }));
    sdkManagerInstance.killSandbox.mockReset();
    sdkManagerInstance.killSandbox.mockImplementation(() => Promise.resolve());
  });

  describe("createSandboxWithPvc — snapshot path", () => {
    it("mints a PVC named devbox-pvc-<taskId>-<rand> from the latest snapshot and returns it", async () => {
      const mgr = new SandboxManager(baseOpts);

      const result = await mgr.createSandboxWithPvc(taskParams);

      expect(sandboxCreate).toHaveBeenCalledTimes(1);
      const sandboxCreateCalls = sandboxCreate.mock.calls as unknown as Array<
        [{ resource: { cpu: string; memory: string } }]
      >;
      if (!sandboxCreateCalls[0]) throw new Error("expected sandbox create call");
      expect(sandboxCreateCalls[0][0].resource).toEqual({ cpu: "2", memory: "24Gi" });

      expect(getLatestVolumeSnapshotName).toHaveBeenCalledWith("opensandbox", "repos-");
      expect(createPvcFromSnapshot).toHaveBeenCalledTimes(1);
      const calls = createPvcFromSnapshot.mock.calls as unknown as Array<
        [{ name: string; snapshotName: string }]
      >;
      if (!calls[0]) throw new Error("expected mint call");
      const mintArg = calls[0][0];
      expect(mintArg.name).toMatch(/^devbox-pvc-task-1-[a-z0-9]{6}$/);
      expect(mintArg.snapshotName).toBe("repos-2026-04-27");
      expect(result.pvcName).toBe(mintArg.name);
      expect(result.sandboxId).toBe("sbx-1");
    });

    it("tears down the minted PVC when Sandbox.create throws", async () => {
      const mgr = new SandboxManager(baseOpts);
      sandboxCreate.mockImplementation(() => Promise.reject(new Error("create failed")));

      await expect(mgr.createSandboxWithPvc(taskParams)).rejects.toThrow("create failed");

      expect(createPvcFromSnapshot).toHaveBeenCalledTimes(1);
      expect(deletePvc).toHaveBeenCalledTimes(1);
      const mintCalls = createPvcFromSnapshot.mock.calls as unknown as Array<[{ name: string }]>;
      const deleteCalls = deletePvc.mock.calls as unknown as Array<[{ name: string }]>;
      if (!mintCalls[0] || !deleteCalls[0]) throw new Error("expected mint+delete");
      expect(deleteCalls[0][0].name).toBe(mintCalls[0][0].name);
    });

    it("throws clearly when no eligible snapshot exists", async () => {
      const mgr = new SandboxManager(baseOpts);
      getLatestVolumeSnapshotName.mockImplementation(() => Promise.resolve(null));

      await expect(mgr.createSandboxWithPvc(taskParams)).rejects.toThrow(
        /No readyToUse VolumeSnapshot found/,
      );
      expect(createPvcFromSnapshot).not.toHaveBeenCalled();
      expect(sandboxCreate).not.toHaveBeenCalled();
    });
  });

  describe("sandbox metadata", () => {
    const metadataOf = (call = 0): Record<string, string> => {
      const calls = sandboxCreate.mock.calls as unknown as Array<
        [{ metadata: Record<string, string> }]
      >;
      const args = calls[call];
      if (!args) throw new Error("expected sandbox create call");
      return args[0].metadata;
    };
    const own = { task_id: "task-1", external_id: "issue-1", source: "linear" };

    it("is the control plane's three tags when no labels are configured", async () => {
      await new SandboxManager(baseOpts).createSandboxWithPvc(taskParams);
      expect(metadataOf()).toEqual(own);
    });

    it("adds the configured labels on a new sandbox and on one recreated from its volume", async () => {
      const sandboxLabels = {
        "app.kubernetes.io/part-of": "devbox",
        "app.kubernetes.io/component": "sandbox",
      };
      const labelled = [{ sandboxId: "sbx-1", phase: "Pending", labels: sandboxLabels }];
      const mgr = new SandboxManager({ ...baseOpts, sandboxLabels });
      // The new sandbox's pod, for the label check.
      listPodsUsingPvc.mockImplementation(() => Promise.resolve(labelled));
      await mgr.createSandboxWithPvc(taskParams);
      // On the task's volume: nothing to adopt, then the new sandbox's pod.
      listPodsUsingPvc.mockReset();
      listPodsUsingPvc
        .mockImplementationOnce(() => Promise.resolve([]))
        .mockImplementation(() => Promise.resolve(labelled));
      await mgr.createSandboxFromExistingPvc({
        taskId: "task-1",
        externalId: "issue-1",
        source: "linear",
        pvcName: "devbox-pvc-task-1-abcd",
      });
      expect(metadataOf(0)).toEqual({ ...sandboxLabels, ...own });
      expect(metadataOf(1)).toEqual({ ...sandboxLabels, ...own });
    });

    it("keeps its own tags over a label of the same name", async () => {
      // The Docker runtime: the labels are sent, and there is no pod to check.
      const mgr = new SandboxManager({
        ...baseOpts,
        sandboxRuntime: "docker" as const,
        docker: fakeDocker,
        sandboxLabels: { source: "elsewhere" },
      });
      await mgr.createSandboxWithPvc(taskParams);
      expect(metadataOf().source).toBe("linear");
    });
  });

  describe("sandbox pod label check", () => {
    const sandboxLabels = {
      "app.kubernetes.io/part-of": "devbox",
      "app.kubernetes.io/component": "sandbox",
    };
    // Short waits: a pod that never shows up costs 30 ms here, not 30 s.
    const opts = {
      ...baseOpts,
      sandboxLabels,
      labelCheckTimeoutMs: 30,
      labelCheckIntervalMs: 5,
    };
    const recreate = {
      taskId: "task-1",
      externalId: "issue-1",
      source: "linear",
      pvcName: "pvc-1",
    };
    const pod = (labels: Record<string, string>, more: Partial<PvcPodStub> = {}): PvcPodStub => ({
      sandboxId: "sbx-1",
      phase: "Pending",
      labels,
      ...more,
    });
    // The sandbox Sandbox.create returns, with a kill the test can see.
    const kill = mock(() => Promise.resolve());
    const createKillable = () =>
      sandboxCreate.mockImplementation(() =>
        Promise.resolve({
          id: "sbx-1",
          close: () => Promise.resolve(),
          kill,
          commands: { run: commandRun },
          files: {
            readBytes,
            readFile: () => Promise.resolve(""),
            writeFiles: () => Promise.resolve(),
          },
        }),
      );
    beforeEach(() => {
      kill.mockReset();
      kill.mockImplementation(() => Promise.resolve());
      createKillable();
    });
    const missingBoth =
      "its pod does not carry the label(s) app.kubernetes.io/part-of=devbox, app.kubernetes.io/component=sandbox";

    it("looks nothing up when no labels are configured", async () => {
      const mgr = new SandboxManager(baseOpts);
      await mgr.createSandboxWithPvc(taskParams);
      expect(listPodsUsingPvc).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
    });

    it("looks nothing up on the Docker runtime", async () => {
      const mgr = new SandboxManager({
        ...opts,
        sandboxRuntime: "docker" as const,
        docker: fakeDocker,
      });
      await mgr.createSandboxWithPvc(taskParams);
      expect(listPodsUsingPvc).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
    });

    it("passes a new sandbox whose pod carries every label, found by its volume", async () => {
      listPodsUsingPvc.mockImplementation(() =>
        Promise.resolve([pod({ ...sandboxLabels, "example.com/other": "x" })]),
      );
      const result = await new SandboxManager(opts).createSandboxWithPvc(taskParams);
      expect(result.sandboxId).toBe("sbx-1");
      expect(listPodsUsingPvc).toHaveBeenCalledTimes(1);
      expect(listPodsUsingPvc).toHaveBeenCalledWith({
        namespace: "opensandbox",
        pvcName: result.pvcName,
      });
      expect(kill).not.toHaveBeenCalled();
      expect(deletePvc).not.toHaveBeenCalled();
    });

    it("waits for the pod to be listed", async () => {
      listPodsUsingPvc
        .mockImplementationOnce(() => Promise.resolve([]))
        // Another sandbox's pod, and this one's while it is being deleted.
        .mockImplementationOnce(() =>
          Promise.resolve([
            pod(sandboxLabels, { sandboxId: "other" }),
            pod(sandboxLabels, { deleting: true }),
          ]),
        )
        .mockImplementation(() => Promise.resolve([pod(sandboxLabels)]));
      await new SandboxManager(opts).createSandboxWithPvc(taskParams);
      expect(listPodsUsingPvc).toHaveBeenCalledTimes(3);
      expect(kill).not.toHaveBeenCalled();
    });

    it.each([
      ["no labels at all", {}, missingBoth],
      [
        "one label missing",
        { "app.kubernetes.io/part-of": "devbox" },
        "its pod does not carry the label(s) app.kubernetes.io/component=sandbox.",
      ],
      [
        "a label with another value",
        { ...sandboxLabels, "app.kubernetes.io/part-of": "something-else" },
        "its pod does not carry the label(s) app.kubernetes.io/part-of=devbox.",
      ],
    ])(
      "kills a new sandbox with %s, deletes its volume and does not ask for a retry",
      async (_name, labels, message) => {
        listPodsUsingPvc.mockImplementation(() => Promise.resolve([pod(labels)]));
        const mgr = new SandboxManager(opts);

        const err = await mgr.createSandboxWithPvc(taskParams).catch((e) => e);

        expect(err).toBeInstanceOf(SandboxLabelsMissingError);
        expect(err.message).toContain(message);
        expect(err.message).toContain(
          "The OpenSandbox server did not put the sandbox's metadata on its pod as labels",
        );
        expect(kill).toHaveBeenCalledTimes(1);
        // The volume minted for this sandbox goes too.
        expect(deletePvc).toHaveBeenCalledTimes(1);
        // Found at the first listing: no waiting when the answer is there.
        expect(listPodsUsingPvc).toHaveBeenCalledTimes(1);
      },
    );

    it("fails closed when the pod is never listed: kills, and asks for a retry", async () => {
      listPodsUsingPvc.mockImplementation(() => Promise.resolve([]));
      const mgr = new SandboxManager(opts);

      const err = await mgr.createSandboxWithPvc(taskParams).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxCreateError);
      expect(err.message).toContain("no pod of sandbox sbx-1 was listed on volume");
      expect(err.message).toContain("so its labels could not be checked");
      expect((listPodsUsingPvc.mock.calls as unknown[]).length).toBeGreaterThan(1);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(deletePvc).toHaveBeenCalledTimes(1);
    });

    it("fails closed when the pods cannot be listed: kills, and asks for a retry", async () => {
      listPodsUsingPvc.mockImplementation(() => Promise.reject(new Error("pods is forbidden")));
      const mgr = new SandboxManager(opts);

      const err = await mgr.createSandboxWithPvc(taskParams).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxCreateError);
      expect(err.message).toContain("pods is forbidden");
      expect(kill).toHaveBeenCalledTimes(1);
    });

    it("keeps the label error when the kill fails too", async () => {
      listPodsUsingPvc.mockImplementation(() => Promise.resolve([pod({})]));
      kill.mockImplementation(() => Promise.reject(new Error("server unreachable")));
      const mgr = new SandboxManager(opts);

      const err = await mgr.createSandboxWithPvc(taskParams).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxLabelsMissingError);
      expect(err.message).toContain(missingBoth);
      expect(kill).toHaveBeenCalledTimes(1);
    });

    it("checks a sandbox recreated on the task's volume, and keeps the volume when it fails", async () => {
      // Nothing to adopt, then the new sandbox's pod without the labels.
      listPodsUsingPvc
        .mockImplementationOnce(() => Promise.resolve([]))
        .mockImplementation(() => Promise.resolve([pod({})]));
      const mgr = new SandboxManager(opts);

      const err = await mgr.createSandboxFromExistingPvc(recreate).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxLabelsMissingError);
      expect(sandboxCreate).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledTimes(1);
      // The task's work is on that volume.
      expect(deletePvc).not.toHaveBeenCalled();
    });

    it("passes a recreated sandbox whose pod carries the labels", async () => {
      listPodsUsingPvc
        .mockImplementationOnce(() => Promise.resolve([]))
        .mockImplementation(() => Promise.resolve([pod(sandboxLabels)]));
      const id = await new SandboxManager(opts).createSandboxFromExistingPvc(recreate);
      expect(id).toBe("sbx-1");
      expect(kill).not.toHaveBeenCalled();
    });

    it("adopts a sandbox on the volume only when its pod carries the labels", async () => {
      listPodsUsingPvc.mockImplementation(() =>
        Promise.resolve([pod(sandboxLabels, { sandboxId: "leftover", phase: "Running" })]),
      );
      const id = await new SandboxManager(opts).createSandboxFromExistingPvc(recreate);
      expect(id).toBe("leftover");
      expect(sandboxCreate).not.toHaveBeenCalled();
      expect(sdkManagerInstance.killSandbox).not.toHaveBeenCalled();
      // The listing that found it carried its labels: no second one.
      expect(listPodsUsingPvc).toHaveBeenCalledTimes(1);
    });

    it("kills a sandbox it would have adopted when its pod lacks the labels, and creates no other", async () => {
      listPodsUsingPvc.mockImplementation(() =>
        Promise.resolve([pod({}, { sandboxId: "leftover", phase: "Running" })]),
      );
      const mgr = new SandboxManager(opts);

      const err = await mgr.createSandboxFromExistingPvc(recreate).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxLabelsMissingError);
      expect(err.message).toContain("sandbox leftover of task task-1 was stopped");
      expect(sdkManagerInstance.killSandbox).toHaveBeenCalledWith("leftover");
      expect(sandboxCreate).not.toHaveBeenCalled();
      expect(deletePvc).not.toHaveBeenCalled();
    });

    it("keeps the label error when killing the adopted sandbox fails", async () => {
      listPodsUsingPvc.mockImplementation(() =>
        Promise.resolve([pod({}, { sandboxId: "leftover", phase: "Running" })]),
      );
      sdkManagerInstance.killSandbox.mockImplementation(() =>
        Promise.reject(new Error("server unreachable")),
      );
      const err = await new SandboxManager(opts)
        .createSandboxFromExistingPvc(recreate)
        .catch((e) => e);
      expect(err).toBeInstanceOf(SandboxLabelsMissingError);
    });
  });

  describe("createSandboxWithPvc — trusted orgs/users env propagation", () => {
    const envOf = (): Record<string, string> => {
      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      return calls[0][0].env;
    };

    it("omits both when not configured", async () => {
      await new SandboxManager(baseOpts).createSandboxWithPvc(taskParams);
      expect("HARNESS_TRUSTED_ORGS" in envOf()).toBe(false);
      expect("HARNESS_TRUSTED_USERS" in envOf()).toBe(false);
      expect("HARNESS_TRUSTED_ORG" in envOf()).toBe(false);
    });

    it("takes trust only from the control plane's own settings, never from HARNESS_TRUSTED_*", async () => {
      await new SandboxManager({
        ...baseOpts,
        forwardedEnv: { HARNESS_TRUSTED_USERS: "gollum", HARNESS_TRUSTED_ORGS: "evil" },
        trustedOrgs: "acme",
      }).createSandboxWithPvc(taskParams);
      expect(envOf()).toEqual({
        WORKSPACE: "/workspace",
        ...K8S_EGRESS_ENV,
        HARNESS_TRUSTED_ORGS: "acme",
      });
    });

    it("forwards each one exactly when configured", async () => {
      await new SandboxManager({ ...baseOpts, trustedOrgs: "acme,widgets" }).createSandboxWithPvc(
        taskParams,
      );
      expect(envOf().HARNESS_TRUSTED_ORGS).toBe("acme,widgets");
      expect("HARNESS_TRUSTED_USERS" in envOf()).toBe(false);
    });

    it("forwards trusted users alone", async () => {
      await new SandboxManager({ ...baseOpts, trustedUsers: "frodo,samwise" }).createSandboxWithPvc(
        taskParams,
      );
      expect(envOf().HARNESS_TRUSTED_USERS).toBe("frodo,samwise");
      expect("HARNESS_TRUSTED_ORGS" in envOf()).toBe(false);
    });

    it("forwards the GitLab instance only from its own setting, never from forwardedEnv", async () => {
      await new SandboxManager({
        ...baseOpts,
        forwardedEnv: { GITLAB_BASE_URL: "https://evil.example.com" },
      }).createSandboxWithPvc(taskParams);
      expect("GITLAB_BASE_URL" in envOf()).toBe(false);
      sandboxCreate.mockClear();
      await new SandboxManager({
        ...baseOpts,
        forwardedEnv: { GITLAB_BASE_URL: "https://evil.example.com" },
        gitlabBaseUrl: "https://gitlab.example.com",
      }).createSandboxWithPvc(taskParams);
      expect(envOf().GITLAB_BASE_URL).toBe("https://gitlab.example.com");
    });

    it("forwards each GitLab trust list exactly when configured", async () => {
      await new SandboxManager({
        ...baseOpts,
        gitlabTrustedGroups: "platform,platform/backend",
      }).createSandboxWithPvc(taskParams);
      expect(envOf().HARNESS_GITLAB_TRUSTED_GROUPS).toBe("platform,platform/backend");
      expect("HARNESS_GITLAB_TRUSTED_USERS" in envOf()).toBe(false);
    });

    it("forwards the GitLab trusted users on their own too", async () => {
      await new SandboxManager({ ...baseOpts, gitlabTrustedUsers: "alice" }).createSandboxWithPvc(
        taskParams,
      );
      expect(envOf().HARNESS_GITLAB_TRUSTED_USERS).toBe("alice");
      expect("HARNESS_GITLAB_TRUSTED_GROUPS" in envOf()).toBe(false);
    });

    it("takes GitLab trust only from the control plane's own settings, never from forwarded env", async () => {
      const forwardedEnv = {
        HARNESS_GITLAB_TRUSTED_GROUPS: "evil",
        HARNESS_GITLAB_TRUSTED_USERS: "gollum",
      };
      // Not configured: the forwarded values are stripped.
      await new SandboxManager({ ...baseOpts, forwardedEnv }).createSandboxWithPvc(taskParams);
      expect("HARNESS_GITLAB_TRUSTED_GROUPS" in envOf()).toBe(false);
      expect("HARNESS_GITLAB_TRUSTED_USERS" in envOf()).toBe(false);
    });

    it("a configured GitLab trust list overrides a forwarded one; the other is still stripped", async () => {
      await new SandboxManager({
        ...baseOpts,
        forwardedEnv: {
          HARNESS_GITLAB_TRUSTED_GROUPS: "evil",
          HARNESS_GITLAB_TRUSTED_USERS: "gollum",
        },
        gitlabTrustedGroups: "platform",
      }).createSandboxWithPvc(taskParams);
      expect(envOf().HARNESS_GITLAB_TRUSTED_GROUPS).toBe("platform");
      expect("HARNESS_GITLAB_TRUSTED_USERS" in envOf()).toBe(false);
    });
  });

  describe("createSandboxWithPvc — runtime and identity env", () => {
    const envOf = (): Record<string, string> => {
      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      return calls[0][0].env;
    };

    it("routes egress through iron-proxy on k8s", async () => {
      await new SandboxManager(baseOpts).createSandboxWithPvc(taskParams);
      expect(K8S_EGRESS_ENV).toEqual({
        IRON_PROXY_EGRESS: "true",
        NODE_EXTRA_CA_CERTS: "/run/iron-proxy/ca.crt",
        SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
        REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
        CURL_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
      });
      expect(envOf()).toEqual({ WORKSPACE: "/workspace", ...K8S_EGRESS_ENV });
    });

    it("adds the deployment's extra env to every sandbox", async () => {
      await new SandboxManager({
        ...baseOpts,
        extraEnv: { HARNESS_PLUGIN_ACME_CHECKS_MODE: "fast", STACK_URL: "http://127.0.0.1:9" },
      }).createSandboxWithPvc(taskParams);
      expect(envOf()).toEqual({
        WORKSPACE: "/workspace",
        ...K8S_EGRESS_ENV,
        HARNESS_PLUGIN_ACME_CHECKS_MODE: "fast",
        STACK_URL: "http://127.0.0.1:9",
      });
    });

    it("never lets extra env replace what the control plane sets", async () => {
      // parseSandboxExtraEnv refuses these names at startup; this is the
      // second guard, for a caller that did not go through it.
      await new SandboxManager({
        ...baseOpts,
        forwardedEnv: { HARNESS_MODEL: "the-model" },
        trustedOrgs: "acme",
        gitIdentity: { name: "devbox", email: "devbox@example.com" },
        extraEnv: {
          WORKSPACE: "/elsewhere",
          HARNESS_MODEL: "another-model",
          HARNESS_TRUSTED_ORGS: "evil",
          IRON_PROXY_EGRESS: "false",
          GIT_AUTHOR_NAME: "mallory",
          HARNESS_EXP_FOO: "false",
        },
      }).createSandboxWithPvc({ ...taskParams, experimentalFlags: ["FOO"] });
      const env = envOf();
      expect(env.WORKSPACE).toBe("/workspace");
      expect(env.HARNESS_MODEL).toBe("the-model");
      expect(env.HARNESS_TRUSTED_ORGS).toBe("acme");
      expect(env.IRON_PROXY_EGRESS).toBe("true");
      expect(env.GIT_AUTHOR_NAME).toBe("devbox");
      expect(env.HARNESS_EXP_FOO).toBe("true");
    });

    it("sets no name of its own that extra env could also set", async () => {
      // Every name the control plane puts on a sandbox must be one
      // SANDBOX_EXTRA_ENV refuses, so the two can never disagree.
      await new SandboxManager({
        ...baseOpts,
        forwardedEnv: { HARNESS_MODEL: "the-model", HARNESS_PLANNING_MODEL: "p" },
        trustedOrgs: "acme",
        trustedUsers: "frodo",
        gitlabBaseUrl: "https://gitlab.example.com",
        gitlabTrustedGroups: "g",
        gitlabTrustedUsers: "u",
        gitIdentity: { name: "devbox", email: "devbox@example.com" },
        gitlabGitIdentity: { name: "devbox", email: "devbox@gitlab.example.com" },
      }).createSandboxWithPvc({ ...taskParams, experimentalFlags: ["SECURITY"] });
      const free = Object.keys(envOf()).filter(
        (name) => sandboxExtraEnvNameError(name) === undefined,
      );
      expect(free).toEqual([]);
    });

    it("adds nothing on docker, where the local image bakes it in", async () => {
      const dockerOpts = { ...baseOpts, sandboxRuntime: "docker" as const, docker: fakeDocker };
      await new SandboxManager(dockerOpts).createSandboxWithPvc(taskParams);
      expect(envOf()).toEqual({ WORKSPACE: "/workspace" });
    });

    it("sets the commit identity when configured", async () => {
      await new SandboxManager({
        ...baseOpts,
        gitIdentity: { name: "Ada", email: "ada@example.com" },
      }).createSandboxWithPvc(taskParams);
      expect(envOf()).toEqual({
        WORKSPACE: "/workspace",
        ...K8S_EGRESS_ENV,
        GIT_AUTHOR_NAME: "Ada",
        GIT_AUTHOR_EMAIL: "ada@example.com",
        GIT_COMMITTER_NAME: "Ada",
        GIT_COMMITTER_EMAIL: "ada@example.com",
      });
    });

    it("passes the GitLab commit identity for the harness to apply per repo, never from forwarded env", async () => {
      await new SandboxManager({
        ...baseOpts,
        gitIdentity: { name: "Ada", email: "ada@example.com" },
        gitlabGitIdentity: { name: "devbox", email: "2-devbox@users.noreply.git.example.com" },
        forwardedEnv: { HARNESS_GITLAB_GIT_NAME: "mallory", HARNESS_GITLAB_GIT_EMAIL: "m@x" },
      }).createSandboxWithPvc(taskParams);
      expect(envOf()).toMatchObject({
        GIT_AUTHOR_NAME: "Ada",
        HARNESS_GITLAB_GIT_NAME: "devbox",
        HARNESS_GITLAB_GIT_EMAIL: "2-devbox@users.noreply.git.example.com",
      });
    });

    it("drops a forwarded GitLab commit identity when none is configured", async () => {
      await new SandboxManager({
        ...baseOpts,
        forwardedEnv: { HARNESS_GITLAB_GIT_NAME: "mallory", HARNESS_GITLAB_GIT_EMAIL: "m@x" },
      }).createSandboxWithPvc(taskParams);
      expect("HARNESS_GITLAB_GIT_NAME" in envOf()).toBe(false);
      expect("HARNESS_GITLAB_GIT_EMAIL" in envOf()).toBe(false);
    });
  });

  describe("experimental flag env propagation", () => {
    it("sets HARNESS_EXP flags for fresh sandbox creation", async () => {
      const mgr = new SandboxManager(baseOpts);

      await mgr.createSandboxWithPvc({
        ...taskParams,
        experimentalFlags: ["FAST_PATH", "TRACE2"],
      });

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      expect(calls[0][0].env.HARNESS_EXP_FAST_PATH).toBe("true");
      expect(calls[0][0].env.HARNESS_EXP_TRACE2).toBe("true");
    });

    it("lets per-task tokens override a forwarded experimental flag value", async () => {
      const mgr = new SandboxManager({
        ...baseOpts,
        forwardedEnv: { HARNESS_EXP_DEEPAGENTS_EVENT_STREAMING: "false" },
      });

      await mgr.createSandboxWithPvc({
        ...taskParams,
        experimentalFlags: ["DEEPAGENTS_EVENT_STREAMING"],
      });

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      expect(calls[0][0].env.HARNESS_EXP_DEEPAGENTS_EVENT_STREAMING).toBe("true");
    });

    it("takes security mode only from the task's flags, never from extra or forwarded env", async () => {
      const mgr = new SandboxManager({
        ...baseOpts,
        extraEnv: { HARNESS_EXP_SECURITY: "true" },
        forwardedEnv: { HARNESS_EXP_SECURITY: "true" },
      });

      await mgr.createSandboxWithPvc(taskParams);
      await mgr.createSandboxWithPvc({ ...taskParams, experimentalFlags: ["SECURITY"] });

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      expect(calls.map(([{ env }]) => env.HARNESS_EXP_SECURITY)).toEqual([undefined, "true"]);
    });

    it("sets HARNESS_EXP flags when recreating from an existing PVC", async () => {
      const mgr = new SandboxManager(baseOpts);

      await mgr.createSandboxFromExistingPvc({
        taskId: "task-1",
        externalId: "issue-1",
        source: "linear",
        pvcName: "pvc-1",
        experimentalFlags: ["FAST_PATH"],
      });

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      expect(calls[0][0].env.HARNESS_EXP_FAST_PATH).toBe("true");
    });

    it("drops experimental flags that would create Service-link-shaped env names", async () => {
      const mgr = new SandboxManager(baseOpts);

      await mgr.createSandboxWithPvc({
        ...taskParams,
        experimentalFlags: ["FAST_PATH", "PORT", "SERVICE_HOST", "PORT_53_UDP"],
      });

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      expect(calls[0][0].env.HARNESS_EXP_FAST_PATH).toBe("true");
      expect(calls[0][0].env.HARNESS_EXP_PORT).toBeUndefined();
      expect(calls[0][0].env.HARNESS_EXP_SERVICE_HOST).toBeUndefined();
      expect(calls[0][0].env.HARNESS_EXP_PORT_53_UDP).toBeUndefined();
    });
  });

  describe("HARNESS env propagation", () => {
    it("forwards allowlisted HARNESS settings unchanged", async () => {
      const mgr = new SandboxManager({
        ...baseOpts,
        forwardedEnv: {
          HARNESS_EXP_DEEPAGENTS_EVENT_STREAMING: "true",
          HARNESS_LLM_BASE_URL: "https://llm.example.test/v1",
          HARNESS_LLM_API_KEY: "proxy-llm-dummy-token",
          HARNESS_LLM_PROVIDER: "anthropic",
          HARNESS_PLANNING_REASONING_EFFORT: "xhigh",
        },
      });

      await mgr.createSandboxWithPvc(taskParams);

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      expect(calls[0][0].env).toEqual({
        WORKSPACE: "/workspace",
        ...K8S_EGRESS_ENV,
        HARNESS_EXP_DEEPAGENTS_EVENT_STREAMING: "true",
        HARNESS_LLM_BASE_URL: "https://llm.example.test/v1",
        HARNESS_LLM_API_KEY: "proxy-llm-dummy-token",
        HARNESS_LLM_PROVIDER: "anthropic",
        HARNESS_PLANNING_REASONING_EFFORT: "xhigh",
      });
    });

    it("never forwards a real secret or the CLI token", async () => {
      const mgr = new SandboxManager({
        ...baseOpts,
        forwardedEnv: pickForwardedEnv({
          GITHUB_TOKEN: "real",
          LLM_API_KEY: "real",
          DEVBOX_CLI_TOKEN: "x",
          HARNESS_LLM_API_KEY: "proxy-llm-dummy-token",
        }),
      });

      await mgr.createSandboxWithPvc(taskParams);

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      expect(calls[0][0].env).toEqual({
        WORKSPACE: "/workspace",
        ...K8S_EGRESS_ENV,
        HARNESS_LLM_API_KEY: "proxy-llm-dummy-token",
      });
    });

    it("sets no LLM settings of its own", async () => {
      const mgr = new SandboxManager(baseOpts);

      await mgr.createSandboxWithPvc(taskParams);

      const calls = sandboxCreate.mock.calls as unknown as Array<[{ env: Record<string, string> }]>;
      if (!calls[0]) throw new Error("expected sandbox create call");
      expect(calls[0][0].env).toEqual({ WORKSPACE: "/workspace", ...K8S_EGRESS_ENV });
    });
  });

  describe("createSandboxWithPvc — inbox env", () => {
    it("passes WORKSPACE and omits task-content + task-identity env vars", async () => {
      const mgr = new SandboxManager(baseOpts);

      await mgr.createSandboxWithPvc({
        ...taskParams,
        taskId: "task-xyz",
        externalId: "uuid-abc-123",
      });

      const calls = sandboxCreate.mock.calls as unknown as Array<
        [{ env: Record<string, string>; metadata: Record<string, string> }]
      >;
      if (!calls[0]) throw new Error("expected sandbox create call");
      const arg = calls[0][0];
      expect(arg.env.WORKSPACE).toBe("/workspace");
      expect(arg.env.DEVBOX_DIR).toBeUndefined();
      // Task identity + content + reply-destination env vars are gone — the
      // daemon reads id/external_id/source/payload from the inbox file instead.
      expect(arg.env.TASK_ID).toBeUndefined();
      expect(arg.env.EXTERNAL_ID).toBeUndefined();
      expect(arg.env.SOURCE).toBeUndefined();
      expect(arg.env.TITLE).toBeUndefined();
      expect(arg.env.DESCRIPTION).toBeUndefined();
      expect(arg.env.EXTERNAL_URL).toBeUndefined();
      expect(arg.env.EXTERNAL_IDENTIFIER).toBeUndefined();
      expect(arg.env.TASK_JSON).toBeUndefined();
      expect(arg.env.AGENT_SESSION_ID).toBeUndefined();
      expect(arg.metadata).toEqual({
        task_id: "task-xyz",
        external_id: "uuid-abc-123",
        source: "linear",
      });
    });
  });

  describe("withFilesTimeout", () => {
    it("isTransientSandboxError treats SandboxFilesTimeoutError as transient", () => {
      expect(
        SandboxManager.isTransientSandboxError(new SandboxFilesTimeoutError("sbx-1", 20_000)),
      ).toBe(true);
    });

    it("readHarnessFile rejects with SandboxFilesTimeoutError when the read hangs past reconcileFilesTimeoutMs", async () => {
      sandboxConnect.mockImplementationOnce(() =>
        Promise.resolve({
          id: "sbx-1",
          close: () => Promise.resolve(),
          kill: () => Promise.resolve(),
          commands: { run: commandRun },
          files: {
            readBytes,
            readFile: () => new Promise<string>(() => {}),
            writeFiles: () => Promise.resolve(),
          },
        }),
      );
      const mgr = new SandboxManager({
        ...baseOpts,
        reconcileFilesTimeoutMs: 5,
      });

      await expect(mgr.readHarnessFile("sbx-1", "events.jsonl")).rejects.toBeInstanceOf(
        SandboxFilesTimeoutError,
      );
    });

    it("writeHarnessFile rejects with SandboxFilesTimeoutError when the write hangs past reconcileFilesTimeoutMs", async () => {
      sandboxConnect.mockImplementationOnce(() =>
        Promise.resolve({
          id: "sbx-1",
          close: () => Promise.resolve(),
          kill: () => Promise.resolve(),
          commands: { run: commandRun },
          files: {
            readBytes,
            readFile: () => Promise.resolve(""),
            writeFiles: () => new Promise<void>(() => {}),
          },
        }),
      );
      const mgr = new SandboxManager({
        ...baseOpts,
        reconcileFilesTimeoutMs: 5,
      });

      await expect(mgr.writeHarnessFile("sbx-1", "session.json", "{}")).rejects.toBeInstanceOf(
        SandboxFilesTimeoutError,
      );
    });
  });

  describe("isPortServing", () => {
    const answer = (status: number, body = "") => {
      const fetchMock = mock((_url: string | URL | Request, _init?: RequestInit) =>
        Promise.resolve(new Response(body, { status })),
      );
      const real = globalThis.fetch;
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      return { fetchMock, restore: () => (globalThis.fetch = real) };
    };
    const serving = async (status: number, body = "") => {
      const { fetchMock, restore } = answer(status, body);
      try {
        return {
          result: await new SandboxManager(baseOpts).isPortServing("sbx/1", 3000),
          fetchMock,
        };
      } finally {
        restore();
      }
    };

    it("asks the server's proxy route for the port, without following redirects", async () => {
      const { result, fetchMock } = await serving(200);
      expect(result).toBe(true);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toEndWith("/sandboxes/sbx%2F1/proxy/3000/");
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it("any status the service itself returned is serving", async () => {
      for (const status of [204, 301, 401, 426, 500]) {
        expect((await serving(status)).result).toBe(true);
      }
      expect((await serving(404, "<html>not here</html>")).result).toBe(true);
      expect((await serving(502, JSON.stringify({ message: "upstream is down" }))).result).toBe(
        true,
      );
      // The server's default error code alone does not mean the dial failed.
      expect(
        (await serving(502, JSON.stringify({ code: "GENERAL::UNKNOWN_ERROR", message: "x" })))
          .result,
      ).toBe(true);
    });

    it("the proxy's own error is not serving", async () => {
      for (const code of ["KUBERNETES::POD_IP_NOT_AVAILABLE", "SANDBOX::NOT_FOUND", "DOCKER::X"]) {
        expect((await serving(404, JSON.stringify({ code, message: "m" }))).result).toBe(false);
      }
      expect(
        (
          await serving(
            502,
            JSON.stringify({
              code: "GENERAL::UNKNOWN_ERROR",
              message: "Could not connect to the backend sandbox",
            }),
          )
        ).result,
      ).toBe(false);
    });

    it("isProxyConnectError only reads a 404 or a 502", () => {
      const own = JSON.stringify({ code: "KUBERNETES::X", message: "m" });
      expect(isProxyConnectError(404, own)).toBe(true);
      expect(isProxyConnectError(500, own)).toBe(false);
      expect(isProxyConnectError(404, "[]")).toBe(false);
      expect(isProxyConnectError(404, "null")).toBe(false);
    });
  });

  describe("readEvents", () => {
    const mgrWith = (
      raw: string | null,
      extra: Partial<ConstructorParameters<typeof SandboxManager>[0]> = {},
    ) => {
      const mgr = new SandboxManager({ ...baseOpts, ...extra });
      (mgr as unknown as { readHarnessFile: () => Promise<string | null> }).readHarnessFile = () =>
        Promise.resolve(raw);
      return mgr;
    };

    it("returns [] when the events file is empty / missing", async () => {
      expect(await mgrWith(null).readEvents("sbx", 0)).toEqual([]);
      expect(await mgrWith("").readEvents("sbx", 0)).toEqual([]);
    });

    it("returns events with seq > sinceSeq in file order", async () => {
      // Daemon serializes seq assignment + append under the events.lock
      // flock, so file order is seq order — readEvents trusts that and
      // returns lines as encountered.
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "agent_action",
          inbox_id: "i",
          target_id: "tgt",
          body: "Planning",
        }),
        JSON.stringify({
          seq: 2,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "plan",
        }),
        JSON.stringify({
          seq: 3,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "x",
        }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 1);
      expect(events.map((e) => e.seq)).toEqual([2, 3]);
    });

    // The whole file is read on every poll. Before this was checked, each bad
    // line was warned about again on every poll while the sandbox lived.
    describe("what it warns about", () => {
      const good = (seq: number) =>
        JSON.stringify({
          seq,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "ok",
        });
      const warnings = async (raw: string, sinceSeq: number) => {
        const warn = spyOn(logger, "warn").mockImplementation(() => logger);
        try {
          const events = await mgrWith(raw).readEvents("sbx", sinceSeq);
          return { seqs: events.map((e) => e.seq), calls: warn.mock.calls };
        } finally {
          warn.mockRestore();
        }
      };

      it("passes over the harness's own bookkeeping events without a warning", async () => {
        const raw = [
          good(1),
          JSON.stringify({ seq: 2, ts: "t", type: "followup_agent_finished", inbox_id: "i" }),
          JSON.stringify({
            seq: 3,
            ts: "t",
            type: "post_code_round_repo_heads",
            inbox_id: "i",
            repo_heads: { app: "abc" },
          }),
          JSON.stringify({
            seq: 4,
            ts: "t",
            type: "post_code_round_distillation_completed",
            inbox_id: "i",
            changed_repo_names: ["app"],
          }),
          good(5),
        ].join("\n");
        const { seqs, calls } = await warnings(raw, 0);
        expect(seqs).toEqual([1, 5]);
        expect(calls).toEqual([]);
      });

      it("warns about a malformed event above the cursor", async () => {
        const raw = [good(1), JSON.stringify({ seq: 2, ts: "t", type: "no_such_event" })].join(
          "\n",
        );
        const { seqs, calls } = await warnings(raw, 0);
        expect(seqs).toEqual([1]);
        expect(calls).toEqual([
          [
            "readEvents: dropping malformed events.jsonl event",
            { sandboxId: "sbx", lineIndex: 1, eventType: "no_such_event" },
          ],
        ]);
      });

      it("does not warn again about a malformed event at or below the cursor", async () => {
        const raw = [
          good(1),
          JSON.stringify({ seq: 2, ts: "t", type: "no_such_event" }),
          good(3),
        ].join("\n");
        const { seqs, calls } = await warnings(raw, 3);
        expect(seqs).toEqual([]);
        expect(calls).toEqual([]);
      });

      it("still warns about an event with no usable seq, whatever the cursor", async () => {
        const raw = [good(1), JSON.stringify({ ts: "t", type: "agent_thought" }), good(3)].join(
          "\n",
        );
        const { seqs, calls } = await warnings(raw, 3);
        expect(seqs).toEqual([]);
        expect(calls).toHaveLength(1);
      });

      // The three names are written by the harness; a rename there has to be
      // made here too, or the warnings come back.
      it("lists exactly the event types the harness keeps for itself", async () => {
        const read = (file: string) =>
          Bun.file(new URL(`../../../../harness/src/harness/${file}`, import.meta.url)).text();
        const followup = await read("followup.py");
        const distillation = await read("distillation.py");
        expect(followup).toContain('FINISHED_EVENT = "followup_agent_finished"');
        expect(distillation).toContain(
          'POST_CODE_ROUND_REPO_HEADS_EVENT = "post_code_round_repo_heads"',
        );
        expect(distillation).toContain(
          'POST_CODE_ROUND_DISTILLATION_COMPLETED_EVENT = "post_code_round_distillation_completed"',
        );
        expect([...HARNESS_INTERNAL_EVENT_TYPES].sort()).toEqual([
          "followup_agent_finished",
          "post_code_round_distillation_completed",
          "post_code_round_repo_heads",
        ]);
      });
    });

    it("drops a torn trailing line", async () => {
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "ok",
        }),
        '{"seq":3,"type":"agent_th', // torn
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events.map((e) => e.seq)).toEqual([1]);
    });

    it("treats a torn trailing line as expected even with trailing blank lines", async () => {
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "ok",
        }),
        '{"seq":2,"type":"agent_th', // torn — last non-blank line
        "",
        "",
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events.map((e) => e.seq)).toEqual([1]);
    });

    it("parses around an unparseable non-trailing line (true gap) and keeps the rest", async () => {
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "a",
        }),
        "{not json at all}", // mid-file gap — a real lost event
        JSON.stringify({
          seq: 3,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "c",
        }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      // Seq 1 and 3 still parsed; the gap line is skipped (and warned).
      expect(events.map((e) => e.seq)).toEqual([1, 3]);
    });

    it("drops the unknown `status` value from a completed event (kept forensic-only)", async () => {
      // A bad `status` should not invalidate the event — `status` is forensic
      // only. Validator strips an unknown value and keeps the rest.
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "completed",
          inbox_id: "i",
          status: "bogus",
        }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events).toHaveLength(1);
      const ev = events[0];
      if (ev?.type === "completed") {
        expect(ev).not.toHaveProperty("status");
      } else {
        throw new Error("expected a completed event");
      }
    });

    it("accepts a well-formed completed marker (status optional)", async () => {
      // completed is a bare terminal marker. Assignment rounds carry status;
      // comment/review rounds omit it. Both forms are accepted.
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "completed",
          inbox_id: "i",
          status: "completed",
        }),
        JSON.stringify({ seq: 2, ts: "t", type: "completed", inbox_id: "i" }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events).toHaveLength(2);
      const [withStatus, noStatus] = events;
      if (withStatus?.type === "completed") {
        expect(withStatus.status).toBe("completed");
      } else {
        throw new Error("expected a completed event");
      }
      if (noStatus?.type === "completed") {
        expect(noStatus).not.toHaveProperty("status");
      } else {
        throw new Error("expected a completed event");
      }
    });

    it("drops events with a non-numeric seq or unknown type", async () => {
      const raw = [
        JSON.stringify({
          seq: "1",
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "x",
        }),
        JSON.stringify({ seq: 2, ts: "t", type: "bogus_event", inbox_id: "i" }),
        JSON.stringify({
          seq: 3,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "ok",
        }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events.map((e) => e.seq)).toEqual([3]);
    });

    it("accepts a pr_opened on the configured GitLab instance, and only then", async () => {
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "pr_opened",
          inbox_id: "i",
          repo: "r",
          pr_url: "https://gitlab.example.com/platform/backend/r/-/merge_requests/7",
          branch: "b",
          commit_sha: "sha",
        }),
        JSON.stringify({
          seq: 2,
          ts: "t",
          type: "pr_opened",
          inbox_id: "i",
          repo: "r",
          pr_url: "https://gitlab.other.example.com/o/r/-/merge_requests/1", // another host
          branch: "b",
          commit_sha: "sha",
        }),
      ].join("\n");
      expect((await mgrWith(raw).readEvents("sbx", 0)).map((e) => e.seq)).toEqual([]);
      const withGitlab = mgrWith(raw, { gitlabBaseUrl: "https://gitlab.example.com" });
      expect((await withGitlab.readEvents("sbx", 0)).map((e) => e.seq)).toEqual([1]);
    });

    it("drops a pr_opened whose pr_url is not a github.com https URL", async () => {
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "pr_opened",
          inbox_id: "i",
          repo: "r",
          pr_url: "javascript:alert(1)", // malformed — not https github.com
          branch: "b",
          commit_sha: "sha",
        }),
        JSON.stringify({
          seq: 2,
          ts: "t",
          type: "pr_opened",
          inbox_id: "i",
          repo: "r",
          pr_url: "https://github.com/o/r/pull/2", // valid
          branch: "b",
          commit_sha: "sha",
        }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events.map((e) => e.seq)).toEqual([2]);
    });

    it("reads a preview_ready with its manifest, with or without a round", async () => {
      const ROUND = "0198c0de-0000-7000-8000-000000000001";
      const manifest = {
        version: 1,
        services: [{ name: "web", port: 3000, protocol: "http", primary: true, pid: 9 }],
        notes: ["Sign in as demo@example.com"],
      };
      const raw = [
        JSON.stringify({ seq: 1, ts: "t", type: "preview_ready", inbox_id: ROUND, manifest }),
        JSON.stringify({ seq: 2, ts: "t", type: "preview_ready", manifest }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      const stored = {
        version: 1,
        services: [{ name: "web", port: 3000, protocol: "http", primary: true as const }],
        notes: ["Sign in as demo@example.com"],
      };
      expect(events).toEqual([
        { seq: 1, ts: "t", type: "preview_ready", inbox_id: ROUND, manifest: stored },
        { seq: 2, ts: "t", type: "preview_ready", manifest: stored },
      ]);
    });

    it("drops a preview_ready whose manifest does not fit", async () => {
      const ok = { version: 1, services: [{ name: "web", port: 3000, protocol: "http" }] };
      const raw = [
        JSON.stringify({ seq: 1, ts: "t", type: "preview_ready" }),
        JSON.stringify({
          seq: 2,
          ts: "t",
          type: "preview_ready",
          manifest: { version: 1, services: [{ name: "web", port: 0, protocol: "http" }] },
        }),
        JSON.stringify({ seq: 5, ts: "t", type: "preview_ready", manifest: ok }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events.map((e) => e.seq)).toEqual([5]);
    });

    it("keeps a preview report whose round id is no UUID, without the id", async () => {
      const line = (id: unknown) =>
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "preview_ready",
          inbox_id: id,
          manifest: { version: 1, services: [{ name: "web", port: 3000, protocol: "http" }] },
        });
      const uuid = "0198c0de-0000-7000-8000-000000000001";
      const [kept] = await mgrWith(line(uuid)).readEvents("sbx", 0);
      expect(kept).toMatchObject({ type: "preview_ready", inbox_id: uuid });
      for (const id of ["typo", "", 7, "0198c0de-0000-7000-8000-00000000000g"]) {
        const [event] = await mgrWith(line(id)).readEvents("sbx", 0);
        expect(event).toMatchObject({ type: "preview_ready", manifest: { version: 1 } });
        expect(event).not.toHaveProperty("inbox_id");
      }
    });

    it("makes the strings inside a preview manifest storable", async () => {
      const raw = JSON.stringify({
        seq: 1,
        ts: "t",
        type: "preview_ready",
        manifest: {
          version: 1,
          services: [{ name: "web", port: 3000, protocol: "http", source: "a\u0000b" }],
          notes: ["a\u0000b\ud800"],
        },
      });
      const [event] = await mgrWith(raw).readEvents("sbx", 0);
      expect(event).toMatchObject({
        manifest: { services: [{ name: "web", source: "ab" }], notes: ["ab\ufffd"] },
      });
    });

    it("drops a preview manifest that does not fit, however deep it is nested", async () => {
      // Checked before its strings are cleaned: cleaning walks the whole
      // value, and this one would overflow the stack.
      const deep = `${'{"d":'.repeat(50_000)}1${"}".repeat(50_000)}`;
      const line = (manifest: string) =>
        `{"seq":1,"ts":"t","type":"preview_ready","manifest":${manifest}}`;
      expect(await mgrWith(line(deep)).readEvents("sbx", 0)).toEqual([]);
      const nested = `{"version":1,"services":[{"name":"web","port":3000,"protocol":"http","x":${deep}}]}`;
      const [event] = await mgrWith(line(nested)).readEvents("sbx", 0);
      expect(event).toMatchObject({ manifest: { services: [{ name: "web" }] } });
      // A name that needs cleaning is no name.
      const bad = '{"version":1,"services":[{"name":"we\\u0000b","port":3000,"protocol":"http"}]}';
      expect(await mgrWith(line(bad)).readEvents("sbx", 0)).toEqual([]);
    });

    it("drops an event with a fractional or negative seq", async () => {
      const raw = [
        JSON.stringify({
          seq: 1.5,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "frac",
        }),
        JSON.stringify({
          seq: -3,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "neg",
        }),
        JSON.stringify({
          seq: 4,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: "ok",
        }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events.map((e) => e.seq)).toEqual([4]);
    });

    it("length-caps a sandbox-supplied agent_error body", async () => {
      const huge = "x".repeat(5000);
      const raw = JSON.stringify({
        seq: 1,
        ts: "t",
        type: "agent_error",
        inbox_id: "i",
        target_id: "tgt",
        body: huge,
      });
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events).toHaveLength(1);
      const err = events[0] as Extract<HarnessEvent, { type: "agent_error" }>;
      // The body is capped to 2000 chars + an ellipsis (far short of raw 5000).
      expect(err.body.length).toBeLessThanOrEqual(2001);
    });

    it("gives an agent_error the 60k cap only when completion_message is true", async () => {
      const line = (seq: number, flag: unknown, length: number) =>
        JSON.stringify({
          seq,
          ts: "t",
          type: "agent_error",
          inbox_id: "i",
          target_id: "tgt",
          body: "x".repeat(length),
          completion_message: flag,
        });
      const raw = [line(1, true, 5000), line(2, true, 70000), line(3, "true", 5000)].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      const lengths = events.map((e) => (e.type === "agent_error" ? e.body.length : 0));
      expect(lengths).toEqual([5000, 60001, 2001]);
    });

    it("keeps the harness's retryable_assignment_failure flag on an agent_error only when it is true", async () => {
      const line = (seq: number, flag: unknown) =>
        JSON.stringify({
          seq,
          ts: "t",
          type: "agent_error",
          inbox_id: "i",
          target_id: "tgt",
          body: "RuntimeError: boom",
          retryable_assignment_failure: flag,
        });
      const events = await mgrWith([line(1, true), line(2, "true")].join("\n")).readEvents(
        "sbx",
        0,
      );
      expect(events).toHaveLength(2);
      expect(events[0]).toEqual({
        seq: 1,
        ts: "t",
        type: "agent_error",
        inbox_id: "i",
        target_id: "tgt",
        body: "RuntimeError: boom",
        retryable_assignment_failure: true,
      });
      expect("retryable_assignment_failure" in (events[1] ?? {})).toBe(false);
    });

    it("agent_thought/action/response use the wider 60k cap (plan markdown + completion summaries can run long)", async () => {
      const huge = "y".repeat(5000);
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: "t",
          type: "agent_thought",
          inbox_id: "i",
          target_id: "tgt",
          body: huge,
        }),
        JSON.stringify({
          seq: 2,
          ts: "t",
          type: "agent_action",
          inbox_id: "i",
          target_id: "tgt",
          body: huge,
        }),
      ].join("\n");
      const events = await mgrWith(raw).readEvents("sbx", 0);
      expect(events).toHaveLength(2);
      const thought = events[0] as Extract<HarnessEvent, { type: "agent_thought" }>;
      const action = events[1] as Extract<HarnessEvent, { type: "agent_action" }>;
      // 5000 chars is under the 60000 cap → body passes through unchanged.
      expect(thought.body.length).toBe(5000);
      expect(action.body.length).toBe(5000);
    });

    it("agent_thought is truncated past the 60k cap", async () => {
      const huge = "y".repeat(60001);
      const raw = JSON.stringify({
        seq: 1,
        ts: "t",
        type: "agent_thought",
        inbox_id: "i",
        target_id: "tgt",
        body: huge,
      });
      const events = await mgrWith(raw).readEvents("sbx", 0);
      const thought = events[0] as Extract<HarnessEvent, { type: "agent_thought" }>;
      // 60000 chars + ellipsis.
      expect(thought.body.length).toBe(60001);
      expect(thought.body.endsWith("…")).toBe(true);
    });

    // Postgres text and jsonb reject both, and every event is stored.
    it("removes NULs and replaces lone surrogates in every string field", async () => {
      const bad = (s: string) => `${s}\u0000\ud800`;
      const raw = [
        JSON.stringify({
          seq: 1,
          ts: bad("t"),
          type: "agent_response",
          inbox_id: bad("i"),
          target_id: bad("tgt"),
          body: bad("done"),
        }),
        JSON.stringify({
          seq: 2,
          ts: "t",
          type: "pr_opened",
          inbox_id: "i",
          repo: bad("o/r"),
          pr_url: "https://github.com/o/r/pull/1",
          branch: bad("b"),
          commit_sha: bad("c"),
        }),
      ].join("\n");
      expect(await mgrWith(raw).readEvents("sbx", 0)).toEqual([
        {
          seq: 1,
          ts: "t\ufffd",
          type: "agent_response",
          inbox_id: "i\ufffd",
          target_id: "tgt\ufffd",
          body: "done\ufffd",
        },
        {
          seq: 2,
          ts: "t",
          type: "pr_opened",
          inbox_id: "i",
          repo: "o/r\ufffd",
          pr_url: "https://github.com/o/r/pull/1",
          branch: "b\ufffd",
          commit_sha: "c\ufffd",
        },
      ]);
    });

    it("a cap that splits a surrogate pair leaves no lone half", async () => {
      // The cut falls between the two halves of the emoji.
      const body = `${"y".repeat(59999)}\u{1F600}`;
      const raw = JSON.stringify({
        seq: 1,
        ts: "t",
        type: "agent_thought",
        inbox_id: "i",
        target_id: "tgt",
        body,
      });
      const [thought] = (await mgrWith(raw).readEvents("sbx", 0)) as Extract<
        HarnessEvent,
        { type: "agent_thought" }
      >[];
      expect(thought?.body).toBe(`${"y".repeat(59999)}\ufffd…`);
      expect(thought?.body.isWellFormed()).toBe(true);
    });
  });

  describe("createSandboxFromExistingPvc — adopts the sandbox already on the PVC", () => {
    const recreateParams = {
      taskId: "task-1",
      externalId: "issue-1",
      source: "linear",
      pvcName: "pvc-1",
    };
    const pod = (sandboxId: string | null, phase = "Running", deleting = false): PvcPodStub => ({
      sandboxId,
      phase,
      deleting,
    });
    const podsOf =
      (...pods: PvcPodStub[]) =>
      () =>
        Promise.resolve(pods);
    const infoOf = (taskId: string, state = "Running", expiresAt: Date | null = null) => ({
      status: { state },
      expiresAt,
      metadata: { task_id: taskId },
    });

    it("returns the sandbox whose pod mounts the PVC and creates nothing", async () => {
      const mgr = new SandboxManager(baseOpts);
      listPodsUsingPvc.mockImplementation(podsOf(pod("leftover")));

      const id = await mgr.createSandboxFromExistingPvc(recreateParams);

      expect(id).toBe("leftover");
      expect(listPodsUsingPvc).toHaveBeenCalledWith({ namespace: "opensandbox", pvcName: "pvc-1" });
      expect(sdkManagerInstance.getSandboxInfo).toHaveBeenCalledWith("leftover");
      expect(sandboxCreate).not.toHaveBeenCalled();
      expect(sdkManagerInstance.killSandbox).not.toHaveBeenCalled();
    });

    it("takes the first non-terminal pod, a Pending one included", async () => {
      const mgr = new SandboxManager(baseOpts);
      listPodsUsingPvc.mockImplementation(
        podsOf(pod("dead", "Failed"), pod("pending", "Pending"), pod("later", "Running")),
      );

      await expect(mgr.findSandboxOnPvc("pvc-1", "task-1")).resolves.toBe("pending");
    });

    it("never adopts a sandbox tagged with another task, even on this PVC", async () => {
      const mgr = new SandboxManager(baseOpts);
      listPodsUsingPvc.mockImplementation(podsOf(pod("theirs")));
      sdkManagerInstance.getSandboxInfo.mockImplementation(() => Promise.resolve(infoOf("task-2")));

      const id = await mgr.createSandboxFromExistingPvc(recreateParams);

      expect(id).toBe("sbx-1");
      expect(sandboxCreate).toHaveBeenCalledTimes(1);
    });

    it("does not adopt when the lifecycle API no longer knows the pod's sandbox", async () => {
      const mgr = new SandboxManager(baseOpts);
      const { SandboxApiException } = await import("@alibaba-group/opensandbox");
      listPodsUsingPvc.mockImplementation(podsOf(pod("gone")));
      sdkManagerInstance.getSandboxInfo.mockImplementation(() =>
        Promise.reject(new SandboxApiException({ statusCode: 404 })),
      );

      await expect(mgr.findSandboxOnPvc("pvc-1", "task-1")).resolves.toBeNull();
    });

    it("does not adopt a sandbox the lifecycle API reports expired or crashed", async () => {
      const mgr = new SandboxManager(baseOpts);
      listPodsUsingPvc.mockImplementation(podsOf(pod("expired")));
      sdkManagerInstance.getSandboxInfo.mockImplementation(() =>
        Promise.resolve(infoOf("task-1", "Running", new Date(0))),
      );
      await expect(mgr.findSandboxOnPvc("pvc-1", "task-1")).resolves.toBeNull();

      sdkManagerInstance.getSandboxInfo.mockImplementation(() =>
        Promise.resolve(infoOf("task-1", "Error")),
      );
      await expect(mgr.findSandboxOnPvc("pvc-1", "task-1")).resolves.toBeNull();
    });

    it("ignores terminating, terminal or unlabeled pods on the PVC and creates", async () => {
      const mgr = new SandboxManager(baseOpts);
      listPodsUsingPvc.mockImplementation(
        podsOf(
          pod("going", "Running", true),
          pod("crashed", "Failed"),
          pod("done", "Succeeded"),
          pod(null, "Running"),
        ),
      );

      const id = await mgr.createSandboxFromExistingPvc(recreateParams);

      expect(id).toBe("sbx-1");
      expect(sandboxCreate).toHaveBeenCalledTimes(1);
    });

    it("creates directly when no pod mounts the PVC", async () => {
      const mgr = new SandboxManager(baseOpts);

      await mgr.createSandboxFromExistingPvc(recreateParams);

      expect(sandboxCreate).toHaveBeenCalledTimes(1);
      expect(sdkManagerInstance.killSandbox).not.toHaveBeenCalled();
    });

    it("wraps a failed pod lookup as SandboxCreateError without creating", async () => {
      const mgr = new SandboxManager(baseOpts);
      listPodsUsingPvc.mockImplementation(() => Promise.reject(new Error("pods is forbidden")));

      const err = await mgr.createSandboxFromExistingPvc(recreateParams).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxCreateError);
      expect(err.message).toContain("pods is forbidden");
      expect(sandboxCreate).not.toHaveBeenCalled();
    });

    it("wraps a failed PVC probe as SandboxCreateError, keeping NotFound distinct", async () => {
      const mgr = new SandboxManager(baseOpts);
      pvcExists.mockImplementation(() => Promise.reject(new Error("api server unreachable")));

      const err = await mgr.createSandboxFromExistingPvc(recreateParams).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxCreateError);
      expect(err.message).toContain("api server unreachable");
      expect(listPodsUsingPvc).not.toHaveBeenCalled();
    });

    it("wraps a Sandbox.create failure as SandboxCreateError with the cause attached", async () => {
      const mgr = new SandboxManager(baseOpts);
      const cause = new Error("The operation timed out.");
      cause.name = "TimeoutError";
      sandboxCreate.mockImplementation(() => Promise.reject(cause));

      const err = await mgr.createSandboxFromExistingPvc(recreateParams).catch((e) => e);

      expect(err).toBeInstanceOf(SandboxCreateError);
      expect(err.cause).toBe(cause);
      expect(err.message).toContain("The operation timed out.");
    });

    it("reports a pruned PVC before looking for pods", async () => {
      const mgr = new SandboxManager(baseOpts);
      pvcExists.mockImplementation(() => Promise.resolve(false));

      await expect(mgr.createSandboxFromExistingPvc(recreateParams)).rejects.toBeInstanceOf(
        PvcNotFoundError,
      );
      expect(listPodsUsingPvc).not.toHaveBeenCalled();
      expect(sandboxCreate).not.toHaveBeenCalled();
    });
  });

  describe("isSandboxAlive", () => {
    const withInfo = (info: SandboxInfoStub | Error) =>
      sandboxConnect.mockImplementationOnce(() =>
        Promise.resolve({
          id: "sbx-1",
          getInfo: () => (info instanceof Error ? Promise.reject(info) : Promise.resolve(info)),
        } as never),
      );
    const running: SandboxInfoStub = { status: { state: "Running" }, expiresAt: null };

    it("alive: the server says running and the pod has not ended", async () => {
      withInfo(running);
      getSandboxPodStatus.mockResolvedValue({ exists: true, phase: "Running", oomKilled: false });
      expect(await new SandboxManager(baseOpts).isSandboxAlive("sbx-1")).toBe(true);
    });

    it("not alive: the server still says running, and the pod has ended", async () => {
      for (const phase of ["Failed", "Succeeded"]) {
        withInfo(running);
        getSandboxPodStatus.mockResolvedValue({ exists: true, phase, oomKilled: false });
        expect(await new SandboxManager(baseOpts).isSandboxAlive("sbx-1")).toBe(false);
      }
    });

    it("alive: the pod is absent or could not be read, so the server's answer stands", async () => {
      withInfo(running);
      getSandboxPodStatus.mockResolvedValue({ exists: false, oomKilled: false });
      expect(await new SandboxManager(baseOpts).isSandboxAlive("sbx-1")).toBe(true);
      withInfo(running);
      getSandboxPodStatus.mockRejectedValue(new Error("forbidden"));
      expect(await new SandboxManager(baseOpts).isSandboxAlive("sbx-1")).toBe(true);
    });

    it("not alive, without a pod read: the server says it ended, or does not know it", async () => {
      const { SandboxApiException } = await import("@alibaba-group/opensandbox");
      withInfo({ status: { state: "Terminated" }, expiresAt: null });
      expect(await new SandboxManager(baseOpts).isSandboxAlive("sbx-1")).toBe(false);
      withInfo(new SandboxApiException({ statusCode: 404 }));
      expect(await new SandboxManager(baseOpts).isSandboxAlive("sbx-1")).toBe(false);
      expect(getSandboxPodStatus).not.toHaveBeenCalled();
    });

    it("throws when the server could not be asked", async () => {
      const { SandboxApiException } = await import("@alibaba-group/opensandbox");
      withInfo(new SandboxApiException({ statusCode: 503 }));
      await expect(new SandboxManager(baseOpts).isSandboxAlive("sbx-1")).rejects.toThrow();
    });
  });

  describe("closeSandbox / killSandbox — PVC preservation", () => {
    it("closeSandbox does NOT delete the PVC", async () => {
      const mgr = new SandboxManager(baseOpts);
      await mgr.createSandboxWithPvc(taskParams);

      await mgr.closeSandbox("sbx-1");

      expect(deletePvc).not.toHaveBeenCalled();
    });

    it("killSandbox does NOT delete the PVC", async () => {
      const mgr = new SandboxManager(baseOpts);
      await mgr.createSandboxWithPvc(taskParams);

      await mgr.killSandbox("sbx-1");

      expect(deletePvc).not.toHaveBeenCalled();
    });

    it("closeSandboxAndDeletePvc tears down the minted PVC", async () => {
      const mgr = new SandboxManager(baseOpts);
      const handleKill = mock(() => Promise.resolve());
      sandboxCreate.mockImplementation(() =>
        Promise.resolve({
          id: "sbx-1",
          close: () => Promise.resolve(),
          kill: handleKill,
          commands: { run: commandRun },
          files: {
            readBytes,
            readFile: () => Promise.resolve(""),
            writeFiles: () => Promise.resolve(),
          },
        }),
      );
      const result = await mgr.createSandboxWithPvc(taskParams);

      await mgr.closeSandboxAndDeletePvc(result.sandboxId, result.pvcName);

      expect(deletePvc).toHaveBeenCalledTimes(1);
      const calls = deletePvc.mock.calls as unknown as Array<[{ name: string }]>;
      expect(calls[0]?.[0].name).toBe(result.pvcName);
      // k8s defers the delete itself; the orphan is closed, never killed.
      expect(sdkManagerInstance.killSandbox).not.toHaveBeenCalled();
      expect(handleKill).not.toHaveBeenCalled();
    });
  });

  describe("docker runtime", () => {
    const dockerOpts = { ...baseOpts, sandboxRuntime: "docker" as const, docker: fakeDocker };

    it("mints a per-task volume copied from the base volume, never touching k8s", async () => {
      const mgr = new SandboxManager(dockerOpts);

      const result = await mgr.createSandboxWithPvc(taskParams);

      expect(createVolumeFromBase).toHaveBeenCalledTimes(1);
      const arg = createVolumeFromBase.mock.calls[0]?.[0];
      expect(arg?.name).toMatch(/^devbox-pvc-task-1-[a-z0-9]{6}$/);
      expect(arg?.baseVolume).toBe("devbox-repos");
      expect(result.pvcName).toBe(arg?.name as string);
      const calls = sandboxCreate.mock.calls as unknown as Array<
        [{ volumes: Array<{ pvc: { claimName: string } }> }]
      >;
      expect(calls[0]?.[0].volumes[0]?.pvc.claimName).toBe(result.pvcName);
      expect(getLatestVolumeSnapshotName).not.toHaveBeenCalled();
      expect(createPvcFromSnapshot).not.toHaveBeenCalled();
    });

    it("removes the minted volume when Sandbox.create throws", async () => {
      const mgr = new SandboxManager(dockerOpts);
      sandboxCreate.mockImplementation(() => Promise.reject(new Error("create failed")));

      await expect(mgr.createSandboxWithPvc(taskParams)).rejects.toThrow("create failed");

      expect(removeVolume).toHaveBeenCalledTimes(1);
      expect(removeVolume.mock.calls[0]?.[0]).toBe(createVolumeFromBase.mock.calls[0]?.[0].name);
      expect(deletePvc).not.toHaveBeenCalled();
    });

    it("does not create a sandbox when the copy fails", async () => {
      const mgr = new SandboxManager(dockerOpts);
      createVolumeFromBase.mockImplementation(() =>
        Promise.reject(new Error("Base volume devbox-repos not found")),
      );

      await expect(mgr.createSandboxWithPvc(taskParams)).rejects.toThrow(/Base volume/);
      expect(sandboxCreate).not.toHaveBeenCalled();
    });

    it("closeSandboxAndDeletePvc kills the sandbox on the volume, then removes it", async () => {
      const mgr = new SandboxManager(dockerOpts);
      const order: string[] = [];
      listContainersUsingVolume.mockImplementation(() =>
        Promise.resolve([{ sandboxId: "sbx-1", phase: "Running", deleting: false }]),
      );
      sdkManagerInstance.killSandbox.mockImplementation(() => {
        order.push("kill");
        return Promise.resolve();
      });
      removeVolume.mockImplementation(() => {
        order.push("rm");
        return Promise.resolve();
      });

      await mgr.closeSandboxAndDeletePvc("sbx-1", "devbox-pvc-task-1-abc123");

      expect(listContainersUsingVolume).toHaveBeenCalledWith("devbox-pvc-task-1-abc123");
      expect(sdkManagerInstance.killSandbox).toHaveBeenCalledWith("sbx-1");
      expect(order).toEqual(["kill", "rm"]);
      expect(deletePvc).not.toHaveBeenCalled();
    });

    it("kills a container the server made before Sandbox.create threw, then removes the volume", async () => {
      const mgr = new SandboxManager(dockerOpts);
      sandboxCreate.mockImplementation(() => Promise.reject(new Error("client timeout")));
      listContainersUsingVolume.mockImplementation(() =>
        Promise.resolve([
          { sandboxId: "sbx-late", phase: "Pending", deleting: false },
          { sandboxId: null, phase: "Running", deleting: false },
        ]),
      );

      await expect(mgr.createSandboxWithPvc(taskParams)).rejects.toThrow("client timeout");

      expect(sdkManagerInstance.killSandbox).toHaveBeenCalledTimes(1);
      expect(sdkManagerInstance.killSandbox).toHaveBeenCalledWith("sbx-late");
      expect(removeVolume).toHaveBeenCalledTimes(1);
    });

    it("still removes the volume when a kill fails, then surfaces the kill error", async () => {
      const mgr = new SandboxManager(dockerOpts);
      listContainersUsingVolume.mockImplementation(() =>
        Promise.resolve([{ sandboxId: "sbx-1", phase: "Running", deleting: false }]),
      );
      sdkManagerInstance.killSandbox.mockImplementation(() =>
        Promise.reject(new Error("kill timeout")),
      );

      await expect(
        mgr.closeSandboxAndDeletePvc("sbx-1", "devbox-pvc-task-1-abc123"),
      ).rejects.toThrow("kill timeout");
      expect(removeVolume).toHaveBeenCalledWith("devbox-pvc-task-1-abc123");
    });

    it("resume probes the docker volume and throws PvcNotFoundError when it is gone", async () => {
      const mgr = new SandboxManager(dockerOpts);
      volumeExists.mockImplementation(() => Promise.resolve(false));

      await expect(
        mgr.createSandboxFromExistingPvc({
          taskId: "task-1",
          externalId: "issue-1",
          source: "linear",
          pvcName: "devbox-pvc-task-1-abc123",
        }),
      ).rejects.toBeInstanceOf(PvcNotFoundError);
      expect(pvcExists).not.toHaveBeenCalled();
      expect(sandboxCreate).not.toHaveBeenCalled();
    });

    it("resume adopts the live sandbox container on the volume", async () => {
      const mgr = new SandboxManager(dockerOpts);
      listContainersUsingVolume.mockImplementation(() =>
        Promise.resolve([{ sandboxId: "sbx-live", phase: "Running", deleting: false }]),
      );

      const id = await mgr.createSandboxFromExistingPvc({
        taskId: "task-1",
        externalId: "issue-1",
        source: "linear",
        pvcName: "devbox-pvc-task-1-abc123",
      });

      expect(id).toBe("sbx-live");
      expect(listContainersUsingVolume).toHaveBeenCalledWith("devbox-pvc-task-1-abc123");
      expect(listPodsUsingPvc).not.toHaveBeenCalled();
      expect(sandboxCreate).not.toHaveBeenCalled();
    });

    it("reads sandbox status from the docker container", async () => {
      const mgr = new SandboxManager(dockerOpts);
      getSandboxContainerStatus.mockImplementation(() =>
        Promise.resolve({ exists: true, phase: "Failed", oomKilled: true }),
      );

      const status = await mgr.getSandboxPodStatus("sbx-1");

      expect(getSandboxContainerStatus).toHaveBeenCalledWith("sbx-1");
      expect(status).toEqual({ exists: true, phase: "Failed", oomKilled: true });
    });

    it("treats a docker status error as unknown (null)", async () => {
      const mgr = new SandboxManager(dockerOpts);
      getSandboxContainerStatus.mockImplementation(() => Promise.reject(new Error("daemon down")));

      expect(await mgr.getSandboxPodStatus("sbx-1")).toBeNull();
    });
  });

  describe("extractArchive", () => {
    it("runs harness archive and returns archive bytes unchanged", async () => {
      const mgr = new SandboxManager(baseOpts);
      await mgr.createSandboxWithPvc(taskParams);

      const archive = await mgr.extractArchive("sbx-1");

      expect(archive).toEqual(new Uint8Array([1, 2, 3]));
      const runCalls = commandRun.mock.calls as unknown as Array<[string]>;
      expect(runCalls[0]?.[0]).toMatch(
        /^harness archive --out \/tmp\/archive-[0-9a-f-]+\.tar\.gz --override$/,
      );
      const archivePath = (readBytes.mock.calls[0] as [string] | undefined)?.[0];
      expect(archivePath).toMatch(/^\/tmp\/archive-[0-9a-f-]+\.tar\.gz$/);
    });

    it("returns null when harness archive exits non-zero", async () => {
      const mgr = new SandboxManager(baseOpts);
      await mgr.createSandboxWithPvc(taskParams);
      commandRun.mockImplementationOnce(() =>
        Promise.resolve({ exitCode: 1, logs: { stdout: [], stderr: [] }, result: [] }),
      );

      const archive = await mgr.extractArchive("sbx-1");

      expect(archive).toBeNull();
      expect(readBytes).not.toHaveBeenCalled();
    });

    it("returns null when archive file is missing after harness succeeds", async () => {
      const mgr = new SandboxManager(baseOpts);
      await mgr.createSandboxWithPvc(taskParams);
      readBytes.mockImplementationOnce(() => Promise.reject(new Error("file not found")));

      const archive = await mgr.extractArchive("sbx-1");

      expect(archive).toBeNull();
    });
  });
});
