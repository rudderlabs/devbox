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
  let now: number;
  let service: PreviewService;

  beforeEach(() => {
    getById = mock(() => Promise.resolve(task()));
    isSandboxAlive = mock(() => Promise.resolve(true));
    isPortServing = mock(() => Promise.resolve(true));
    now = 1_000_000;
    service = new PreviewService({ getById } as never, { isSandboxAlive, isPortServing } as never, {
      gatewayDomain: "preview.example.com",
      now: () => now,
    });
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

    it("expired: the volume is gone, with or without a sandbox that is gone", async () => {
      getById.mockResolvedValue(task({ sandboxId: null, pvcName: null }));
      expect((await service.getState(ID)).kind).toBe("expired");
      isSandboxAlive.mockResolvedValue(false);
      getById.mockResolvedValue(task({ pvcName: null }));
      expect((await service.getState(ID)).kind).toBe("expired");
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
