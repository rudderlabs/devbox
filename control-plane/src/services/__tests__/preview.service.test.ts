import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { Task } from "../../db/schema";
import type { PreviewManifest } from "../../types/preview";
import { PreviewService } from "../preview.service";

const ID = "0198c0de-0000-7000-8000-000000000001";
const MANIFEST: PreviewManifest = {
  version: 1,
  services: [
    { name: "web", port: 3000, protocol: "http", primary: true },
    { name: "api", port: 8080, protocol: "http" },
  ],
};
const task = (over: Partial<Task> = {}): Task =>
  ({
    id: ID,
    sandboxId: "sbx-1",
    pvcName: "vol-1",
    previewManifest: MANIFEST,
    previewReadyAt: new Date(),
    ...over,
  }) as Task;

describe("PreviewService", () => {
  let getById: ReturnType<typeof mock>;
  let isSandboxAlive: ReturnType<typeof mock>;
  let isPortServing: ReturnType<typeof mock>;
  let killSandbox: ReturnType<typeof mock>;
  let hasPendingPreviewWake: ReturnType<typeof mock>;
  let appendPreviewWakeIfAbsent: ReturnType<typeof mock>;
  let countPendingPreviewResumes: ReturnType<typeof mock>;
  let clearStaleSandboxForPreviewWake: ReturnType<typeof mock>;
  let lastPreviewWake: ReturnType<typeof mock>;
  let hasFailedRound: ReturnType<typeof mock>;
  let now: number;
  let service: PreviewService;

  beforeEach(() => {
    getById = mock(() => Promise.resolve(task()));
    isSandboxAlive = mock(() => Promise.resolve(true));
    isPortServing = mock(() => Promise.resolve(true));
    killSandbox = mock(() => Promise.resolve());
    now = 1_000_000;
    hasPendingPreviewWake = mock(() => Promise.resolve(false));
    appendPreviewWakeIfAbsent = mock(() => Promise.resolve({ id: "wake-1" }));
    countPendingPreviewResumes = mock(() => Promise.resolve(0));
    clearStaleSandboxForPreviewWake = mock(() => Promise.resolve([{ id: ID }]));
    lastPreviewWake = mock(() => Promise.resolve(null as unknown));
    hasFailedRound = mock(() => Promise.resolve(false));
    service = new PreviewService(
      { getById, clearStaleSandboxForPreviewWake } as never,
      {
        hasPendingPreviewWake,
        appendPreviewWakeIfAbsent,
        countPendingPreviewResumes,
        lastPreviewWake,
        hasFailedRound,
      } as never,
      { isSandboxAlive, isPortServing, killSandbox } as never,
      { gatewayDomain: "preview.example.com", maxConcurrentResumes: 2, now: () => now },
    );
  });

  describe("getState", () => {
    it("unknown: not a task id, without asking the database, or no such task", async () => {
      for (const id of ["", "x", "1; DROP TABLE tasks", `${ID}x`]) {
        expect((await service.getState(id)).kind).toBe("unknown");
      }
      expect(getById).not.toHaveBeenCalled();
      getById.mockResolvedValue(null);
      expect((await service.getState(ID)).kind).toBe("unknown");
    });

    it("unavailable: the task has no manifest, or one that does not fit", async () => {
      getById.mockResolvedValue(task({ previewManifest: null }));
      expect((await service.getState(ID)).kind).toBe("unavailable");
      getById.mockResolvedValue(task({ previewManifest: { version: 1, services: "x" } }));
      expect((await service.getState(ID)).kind).toBe("unavailable");
      expect(isSandboxAlive).not.toHaveBeenCalled();
    });

    it("live: the task's sandbox is running", async () => {
      const state = await service.getState(ID);
      expect(state).toMatchObject({ kind: "live", sandboxId: "sbx-1" });
      expect(isSandboxAlive).toHaveBeenCalledWith("sbx-1");
    });

    it("stale: the task names a sandbox that is gone, and its volume remains", async () => {
      isSandboxAlive.mockResolvedValue(false);
      expect(await service.getState(ID)).toMatchObject({ kind: "stale", sandboxId: "sbx-1" });
    });

    it("checking: asking about the sandbox failed, so nothing is concluded", async () => {
      isSandboxAlive.mockRejectedValue(new Error("server down"));
      expect((await service.getState(ID)).kind).toBe("checking");
    });

    it("dormant: no sandbox, and the volume remains", async () => {
      getById.mockResolvedValue(task({ sandboxId: null }));
      expect((await service.getState(ID)).kind).toBe("dormant");
      expect(isSandboxAlive).not.toHaveBeenCalled();
    });

    it("waking: a wake waits for its sandbox, whatever else the task row says", async () => {
      hasPendingPreviewWake.mockResolvedValue(true);
      getById.mockResolvedValue(task({ sandboxId: null }));
      expect((await service.getState(ID)).kind).toBe("waking");
      // A sandbox that is gone, or that could not be asked about.
      getById.mockResolvedValue(task());
      isSandboxAlive.mockResolvedValue(false);
      expect((await service.getState(ID)).kind).toBe("waking");
      isSandboxAlive.mockRejectedValue(new Error("server down"));
      expect((await service.getState(ID)).kind).toBe("waking");
    });

    it("live wins over a wake that is still pending: the sandbox is there", async () => {
      hasPendingPreviewWake.mockResolvedValue(true);
      expect((await service.getState(ID)).kind).toBe("live");
      expect(hasPendingPreviewWake).not.toHaveBeenCalled();
    });

    it("failed: a round of the task failed, so a stopped preview is not brought back", async () => {
      hasFailedRound.mockResolvedValue(true);
      getById.mockResolvedValue(task({ sandboxId: null }));
      expect((await service.getState(ID)).kind).toBe("failed");
      isSandboxAlive.mockResolvedValue(false);
      getById.mockResolvedValue(task());
      expect((await service.getState(ID)).kind).toBe("failed");
      // One that still runs is shown: nothing is started for it.
      isSandboxAlive.mockResolvedValue(true);
      expect((await service.getState(ID)).kind).toBe("live");
      // With no volume it is expired, as any task.
      getById.mockResolvedValue(task({ sandboxId: null, pvcName: null }));
      expect((await service.getState(ID)).kind).toBe("expired");
    });

    it("expired: the last wake found no volume, though the task still names one", async () => {
      getById.mockResolvedValue(task({ sandboxId: null }));
      lastPreviewWake.mockResolvedValue({
        at: new Date(now - 1000),
        status: "failed",
        failureReason: "workspace_missing",
      });
      expect((await service.getState(ID)).kind).toBe("expired");
      // No wake is queued for it again.
      expect(await service.wake(ID)).toBe("expired");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
      // A wake that failed for another reason, or that worked, expires nothing.
      lastPreviewWake.mockResolvedValue({
        at: new Date(now - 1000),
        status: "failed",
        failureReason: "sandbox crashed",
      });
      expect((await service.getState(ID)).kind).toBe("dormant");
      lastPreviewWake.mockResolvedValue({
        at: new Date(now - 1000),
        status: "responded",
        failureReason: null,
      });
      expect((await service.getState(ID)).kind).toBe("dormant");
    });

    it("expired: the volume is gone, with or without a sandbox that is gone", async () => {
      getById.mockResolvedValue(task({ sandboxId: null, pvcName: null }));
      expect((await service.getState(ID)).kind).toBe("expired");
      isSandboxAlive.mockResolvedValue(false);
      getById.mockResolvedValue(task({ pvcName: null }));
      expect((await service.getState(ID)).kind).toBe("expired");
    });
  });

  describe("wake", () => {
    const dormant = () => getById.mockResolvedValue(task({ sandboxId: null, key: "ABC-1" }));
    const queued = () => appendPreviewWakeIfAbsent.mock.calls[0]?.[0];

    it("queues a resume for a stopped preview, with the task's identity", async () => {
      dormant();
      expect(await service.wake(ID, "api")).toBe("woken");
      expect(queued()).toEqual({
        taskId: ID,
        externalId: `preview-wake:${ID}:${now}`,
        payload: {
          task_id: ID,
          task_key: "ABC-1",
          requested_at: new Date(now).toISOString(),
          mode: "resume",
          target_service: "api",
        },
      });
      expect(clearStaleSandboxForPreviewWake).not.toHaveBeenCalled();
    });

    it("passes on only a service the manifest names", async () => {
      dormant();
      await service.wake(ID, "db; rm -rf /");
      expect(queued().payload).not.toHaveProperty("target_service");
    });

    it("each wake has its own external id, so a task can be woken again later", async () => {
      dormant();
      await service.wake(ID);
      now += 60_000;
      await service.wake(ID);
      const ids = appendPreviewWakeIfAbsent.mock.calls.map((c) => c[0].externalId);
      expect(new Set(ids).size).toBe(2);
    });

    it("already_waking when one is in flight: by the state, or by the insert", async () => {
      dormant();
      hasPendingPreviewWake.mockResolvedValue(true);
      expect(await service.wake(ID)).toBe("already_waking");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
      // Two requests passed the state check together; the index kept one row.
      hasPendingPreviewWake.mockResolvedValue(false);
      appendPreviewWakeIfAbsent.mockResolvedValue(null);
      expect(await service.wake(ID)).toBe("already_waking");
    });

    it("queues nothing while the sandbox could not be asked about", async () => {
      isSandboxAlive.mockRejectedValue(new Error("server down"));
      expect(await service.wake(ID)).toBe("already_waking");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
      expect(clearStaleSandboxForPreviewWake).not.toHaveBeenCalled();
    });

    it("capacity: no resume is queued once enough wait for a sandbox", async () => {
      dormant();
      countPendingPreviewResumes.mockResolvedValue(2);
      expect(await service.wake(ID)).toBe("capacity");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
      countPendingPreviewResumes.mockResolvedValue(1);
      expect(await service.wake(ID)).toBe("woken");
    });

    it("a stale sandbox is stopped and dropped from the task first, then the resume is queued", async () => {
      isSandboxAlive.mockResolvedValue(false);
      const order: string[] = [];
      killSandbox.mockImplementation(() => {
        order.push("kill");
        return Promise.resolve();
      });
      clearStaleSandboxForPreviewWake.mockImplementation(() => {
        order.push("clear");
        return Promise.resolve([{ id: ID }]);
      });
      expect(await service.wake(ID)).toBe("woken");
      expect(killSandbox).toHaveBeenCalledWith("sbx-1");
      expect(clearStaleSandboxForPreviewWake).toHaveBeenCalledWith({
        taskId: ID,
        sandboxId: "sbx-1",
      });
      expect(order).toEqual(["kill", "clear"]);
      expect(queued().payload.mode).toBe("resume");
    });

    it("a stale sandbox that could not be stopped stays on the task, and nothing is queued", async () => {
      isSandboxAlive.mockResolvedValue(false);
      killSandbox.mockRejectedValue(new Error("server down"));
      expect(await service.wake(ID)).toBe("already_waking");
      expect(clearStaleSandboxForPreviewWake).not.toHaveBeenCalled();
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("a queued wake that waits for a sandbox that is gone gets that sandbox dropped, and no second row", async () => {
      isSandboxAlive.mockResolvedValue(false);
      hasPendingPreviewWake.mockResolvedValue(true);
      expect(await service.wake(ID)).toBe("already_waking");
      expect(killSandbox).toHaveBeenCalledWith("sbx-1");
      expect(clearStaleSandboxForPreviewWake).toHaveBeenCalledWith({
        taskId: ID,
        sandboxId: "sbx-1",
      });
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("a queued wake for a task with no sandbox touches no sandbox", async () => {
      hasPendingPreviewWake.mockResolvedValue(true);
      getById.mockResolvedValue(task({ sandboxId: null }));
      expect(await service.wake(ID)).toBe("already_waking");
      expect(killSandbox).not.toHaveBeenCalled();
      expect(clearStaleSandboxForPreviewWake).not.toHaveBeenCalled();
    });

    it("a stale sandbox someone else already dealt with queues nothing", async () => {
      isSandboxAlive.mockResolvedValue(false);
      clearStaleSandboxForPreviewWake.mockResolvedValue([]);
      expect(await service.wake(ID)).toBe("already_waking");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("a stale sandbox is left alone when the wake is refused for capacity", async () => {
      isSandboxAlive.mockResolvedValue(false);
      countPendingPreviewResumes.mockResolvedValue(2);
      expect(await service.wake(ID)).toBe("capacity");
      expect(killSandbox).not.toHaveBeenCalled();
      expect(clearStaleSandboxForPreviewWake).not.toHaveBeenCalled();
    });

    it("a running preview needs nothing: no service named, an unknown one, or one that answers", async () => {
      expect(await service.wake(ID)).toBe("already_live");
      expect(await service.wake(ID, "db")).toBe("already_live");
      expect(await service.wake(ID, "web")).toBe("already_live");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("repair: a running sandbox whose named service does not answer, capacity or not", async () => {
      isPortServing.mockResolvedValue(false);
      countPendingPreviewResumes.mockResolvedValue(99);
      expect(await service.wake(ID, "web")).toBe("woken");
      expect(queued().payload).toMatchObject({ mode: "repair", target_service: "web" });
      expect(countPendingPreviewResumes).not.toHaveBeenCalled();
      expect(clearStaleSandboxForPreviewWake).not.toHaveBeenCalled();
    });

    it("no repair within five minutes of the task's last wake, of either mode", async () => {
      isPortServing.mockResolvedValue(false);
      lastPreviewWake.mockResolvedValue({ at: new Date(now - 4 * 60_000), status: "responded" });
      expect(await service.wake(ID, "web")).toBe("already_waking");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
      lastPreviewWake.mockResolvedValue({ at: new Date(now - 6 * 60_000), status: "responded" });
      expect(await service.wake(ID, "web")).toBe("woken");
    });

    it("a resume is not held back by an earlier wake", async () => {
      dormant();
      lastPreviewWake.mockResolvedValue({ at: new Date(now - 1000), status: "responded" });
      expect(await service.wake(ID)).toBe("woken");
    });

    it("a task with a failed round is never woken", async () => {
      dormant();
      hasFailedRound.mockResolvedValue(true);
      expect(await service.wake(ID, "web")).toBe("failed");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
      expect(countPendingPreviewResumes).not.toHaveBeenCalled();
    });

    it("nothing can come back for no task, no preview or no volume", async () => {
      getById.mockResolvedValue(null);
      expect(await service.wake(ID)).toBe("unknown");
      expect(await service.wake("not-a-task")).toBe("unknown");
      getById.mockResolvedValue(task({ previewManifest: null }));
      expect(await service.wake(ID)).toBe("unavailable");
      getById.mockResolvedValue(task({ sandboxId: null, pvcName: null }));
      expect(await service.wake(ID)).toBe("expired");
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });
  });

  it("builds the gateway address and resolves only named services", () => {
    expect(service.gatewayUrl("sbx-1", 3000)).toBe("https://sbx-1-3000.preview.example.com");
    expect(service.resolveService(MANIFEST, "api")).toBe(8080);
    expect(service.resolveService(MANIFEST, "db")).toBeNull();
  });

  describe("isServiceReady", () => {
    it("keeps a yes for 30 seconds and asks again after", async () => {
      expect(await service.isServiceReady("sbx-1", 3000)).toBe(true);
      now += 29_000;
      expect(await service.isServiceReady("sbx-1", 3000)).toBe(true);
      expect(isPortServing).toHaveBeenCalledTimes(1);
      now += 2_000;
      await service.isServiceReady("sbx-1", 3000);
      expect(isPortServing).toHaveBeenCalledTimes(2);
    });

    it("never keeps a no, and keeps answers apart by sandbox and port", async () => {
      isPortServing.mockResolvedValue(false);
      expect(await service.isServiceReady("sbx-1", 3000)).toBe(false);
      isPortServing.mockResolvedValue(true);
      expect(await service.isServiceReady("sbx-1", 3000)).toBe(true);
      await service.isServiceReady("sbx-1", 8080);
      await service.isServiceReady("sbx-2", 3000);
      expect(isPortServing).toHaveBeenCalledTimes(4);
    });

    it("shares one call between callers that ask at the same time", async () => {
      let release: (v: boolean) => void = () => {};
      isPortServing.mockImplementation(() => new Promise<boolean>((r) => (release = r)));
      const both = Promise.all([
        service.isServiceReady("sbx-1", 3000),
        service.isServiceReady("sbx-1", 3000),
      ]);
      release(true);
      expect(await both).toEqual([true, true]);
      expect(isPortServing).toHaveBeenCalledTimes(1);
    });

    it("a timeout is not ready; a server that cannot be asked counts as ready", async () => {
      const timeout = new Error("timed out");
      timeout.name = "TimeoutError";
      isPortServing.mockRejectedValue(timeout);
      expect(await service.isServiceReady("sbx-1", 3000)).toBe(false);
      isPortServing.mockRejectedValue(new Error("connection refused"));
      expect(await service.isServiceReady("sbx-1", 3000)).toBe(true);
      // Neither answer is kept.
      isPortServing.mockResolvedValue(false);
      expect(await service.isServiceReady("sbx-1", 3000)).toBe(false);
    });
  });
});
