import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { Task } from "../../db/schema";
import { createPreviewRoutes } from "../../routes/preview";
import { PreviewService } from "../../services/preview.service";
import { PreviewController } from "../preview.controller";

const ID = "0198c0de-0000-7000-8000-000000000001";
const GATEWAY = "https://sbx-1-3000.preview.example.com";
const MANIFEST = {
  version: 1,
  services: [
    { name: "web", port: 3000, protocol: "http", primary: true },
    { name: "api", port: 8080, protocol: "http" },
  ],
  notes: ["Sign in as demo@example.com"],
};
const task = (over: Partial<Task> = {}): Task =>
  ({ id: ID, sandboxId: "sbx-1", pvcName: "vol-1", previewManifest: MANIFEST, ...over }) as Task;
const HTML = { accept: "text/html,application/xhtml+xml" };

describe("preview routes", () => {
  let getById: ReturnType<typeof mock>;
  let isSandboxAlive: ReturnType<typeof mock>;
  let isPortServing: ReturnType<typeof mock>;
  let hasPendingPreviewWake: ReturnType<typeof mock>;
  let appendPreviewWakeIfAbsent: ReturnType<typeof mock>;
  let countPendingPreviewResumes: ReturnType<typeof mock>;
  let hasFailedRound: ReturnType<typeof mock>;
  let app: ReturnType<typeof createPreviewRoutes>;
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(`http://devbox.example${path}`, { headers });

  beforeEach(() => {
    getById = mock(() => Promise.resolve(task()));
    isSandboxAlive = mock(() => Promise.resolve(true));
    isPortServing = mock(() => Promise.resolve(true));
    hasPendingPreviewWake = mock(() => Promise.resolve(false));
    appendPreviewWakeIfAbsent = mock(() => Promise.resolve({ id: "wake-1" }));
    countPendingPreviewResumes = mock(() => Promise.resolve(0));
    hasFailedRound = mock(() => Promise.resolve(false));
    const service = new PreviewService(
      {
        getById,
        clearStaleSandboxForPreviewWake: mock(() => Promise.resolve([{ id: ID }])),
      } as never,
      {
        hasPendingPreviewWake,
        appendPreviewWakeIfAbsent,
        countPendingPreviewResumes,
        hasFailedRound,
        lastPreviewWake: mock(() => Promise.resolve(null)),
      } as never,
      { isSandboxAlive, isPortServing, killSandbox: mock(() => Promise.resolve()) } as never,
      { gatewayDomain: "preview.example.com", maxConcurrentResumes: 5 },
    );
    app = createPreviewRoutes(new PreviewController(service));
  });
  const dormant = () => getById.mockResolvedValue(task({ sandboxId: null }));
  const expired = () => getById.mockResolvedValue(task({ sandboxId: null, pvcName: null }));
  const noPreview = () => getById.mockResolvedValue(task({ previewManifest: null }));
  const noTask = () => getById.mockResolvedValue(null);

  it("no answer may be cached, whatever it is", async () => {
    for (const path of [
      `/preview/${ID}`,
      `/preview/${ID}/svc/web`,
      `/preview/${ID}/status`,
      "/preview/x",
    ]) {
      expect((await get(path)).headers.get("cache-control")).toBe("no-store");
    }
  });

  it("only the wake takes anything but GET, and no GET queues a wake", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      for (const path of [`/preview/${ID}`, `/preview/${ID}/svc/web`, `/preview/${ID}/status`]) {
        const res = await app.request(`http://devbox.example${path}`, { method });
        expect(res.status).toBe(404);
      }
    }
    expect((await get(`/preview/${ID}/wake`)).status).toBe(404);
    dormant();
    for (const path of [`/preview/${ID}`, `/preview/${ID}/svc/web`, `/preview/${ID}/status`]) {
      await get(path);
      await get(path, HTML);
    }
    expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
  });

  describe("the task's page", () => {
    it("lists the services and notes of a live preview", async () => {
      const res = await get(`/preview/${ID}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`/preview/${ID}/svc/api`);
      expect(html).toContain("Sign in as demo@example.com");
    });

    it("answers each other state with its own page and status", async () => {
      // Stopped, a sandbox that is gone, and a wake in flight: the page that
      // wakes at once and waits.
      const starts = async () => {
        const html = await (await get(`/preview/${ID}`)).text();
        expect(html).toContain("Starting preview");
        expect(html).toContain(JSON.stringify(`/preview/${ID}/wake`));
        expect(html).toContain("var wakeAfter = 0;");
      };
      dormant();
      await starts();
      hasPendingPreviewWake.mockResolvedValue(true);
      await starts();
      hasPendingPreviewWake.mockResolvedValue(false);
      isSandboxAlive.mockResolvedValue(false);
      getById.mockResolvedValue(task());
      await starts();
      noPreview();
      expect(await (await get(`/preview/${ID}`)).text()).toContain("No preview yet");
      expired();
      expect((await get(`/preview/${ID}`)).status).toBe(410);
      noTask();
      expect((await get(`/preview/${ID}`)).status).toBe(404);
      expect((await get("/preview/not-a-task")).status).toBe(404);
    });
  });

  describe("a service", () => {
    it("redirects to the gateway, keeping the path and the query", async () => {
      const res = await get(`/preview/${ID}/svc/web/a/b%20c?x=1&y=%2F`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`${GATEWAY}/a/b%20c?x=1&y=%2F`);
      expect((await get(`/preview/${ID}/svc/web`)).headers.get("location")).toBe(GATEWAY);
      expect((await get(`/preview/${ID}/svc/api/`)).headers.get("location")).toBe(
        "https://sbx-1-8080.preview.example.com/",
      );
    });

    it("the redirect always goes to the gateway, whatever the path holds", async () => {
      for (const tail of [
        "//evil.example/x",
        "/%2F%2Fevil.example",
        "/@evil.example",
        "/\\\\evil.example",
      ]) {
        const location = (await get(`/preview/${ID}/svc/web${tail}`)).headers.get("location") ?? "";
        expect(new URL(location).host).toBe("sbx-1-3000.preview.example.com");
      }
    });

    it("404s a name the manifest does not have, running or not", async () => {
      expect((await get(`/preview/${ID}/svc/db`)).status).toBe(404);
      expect(isPortServing).not.toHaveBeenCalled();
      dormant();
      const res = await get(`/preview/${ID}/svc/db`, HTML);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ status: "unknown_service" });
    });

    it("while the port does not answer: a starting page for a browser, 503 for a script", async () => {
      isPortServing.mockResolvedValue(false);
      const page = await get(`/preview/${ID}/svc/web/a?x=1`, HTML);
      expect(page.status).toBe(200);
      const html = await page.text();
      const target = encodeURIComponent("web/a?x=1");
      expect(html).toContain(JSON.stringify(`/preview/${ID}/status?target=${target}`));
      // A repair is asked for only after the service had time to start.
      expect(html).toContain(JSON.stringify(`/preview/${ID}/wake?target=${target}`));
      expect(html).toContain("var wakeAfter = 30000;");
      const api = await get(`/preview/${ID}/svc/web`);
      expect(api.status).toBe(503);
      expect(api.headers.get("retry-after")).toBe("10");
      expect(await api.json()).toEqual({
        status: "starting",
        wake: `/preview/${ID}/wake?target=web`,
      });
    });

    it("while the sandbox is not running: a page for a browser, 503 for a script", async () => {
      dormant();
      const html = await (await get(`/preview/${ID}/svc/web/a`, HTML)).text();
      expect(html).toContain(
        JSON.stringify(`/preview/${ID}/wake?target=${encodeURIComponent("web/a")}`),
      );
      expect(html).toContain("var wakeAfter = 0;");
      const api = await get(`/preview/${ID}/svc/web`);
      expect(api.status).toBe(503);
      expect(api.headers.get("retry-after")).toBe("60");
      expect(await api.json()).toEqual({
        status: "dormant",
        wake: `/preview/${ID}/wake?target=web`,
      });
      hasPendingPreviewWake.mockResolvedValue(true);
      expect(await (await get(`/preview/${ID}/svc/web`)).json()).toMatchObject({
        status: "waking",
      });
      expect(isPortServing).not.toHaveBeenCalled();
    });

    it("no preview, expired and unknown, for a browser and for a script", async () => {
      noPreview();
      expect((await get(`/preview/${ID}/svc/web`, HTML)).status).toBe(200);
      expect((await get(`/preview/${ID}/svc/web`)).status).toBe(404);
      expired();
      expect((await get(`/preview/${ID}/svc/web`, HTML)).status).toBe(410);
      expect(await (await get(`/preview/${ID}/svc/web`)).json()).toEqual({ status: "expired" });
      noTask();
      expect((await get(`/preview/${ID}/svc/web`, HTML)).status).toBe(404);
      expect(await (await get(`/preview/${ID}/svc/web`)).json()).toEqual({ status: "unknown" });
    });
  });

  describe("status", () => {
    const status = async (query = "") => {
      const res = await get(`/preview/${ID}/status${query}`);
      return { code: res.status, body: await res.json() };
    };

    it("live with the target's address once its port answers", async () => {
      expect(await status(`?target=${encodeURIComponent("web/a?x=1")}`)).toEqual({
        code: 200,
        body: { status: "live", url: `${GATEWAY}/a?x=1` },
      });
    });

    it("starting while the target's port does not answer", async () => {
      isPortServing.mockResolvedValue(false);
      expect(await status("?target=web")).toEqual({ code: 200, body: { status: "starting" } });
    });

    it("live without an address when no target, or one the manifest does not have", async () => {
      expect(await status()).toEqual({ code: 200, body: { status: "live" } });
      expect(await status("?target=db")).toEqual({ code: 200, body: { status: "live" } });
      expect(await status(`?target=${encodeURIComponent("//evil.example")}`)).toEqual({
        code: 200,
        body: { status: "live" },
      });
      expect(isPortServing).not.toHaveBeenCalled();
    });

    it("the other states by name, and 404 for no task", async () => {
      dormant();
      expect(await status()).toEqual({ code: 200, body: { status: "dormant" } });
      hasPendingPreviewWake.mockResolvedValue(true);
      expect(await status()).toEqual({ code: 200, body: { status: "waking" } });
      hasPendingPreviewWake.mockResolvedValue(false);
      noPreview();
      expect(await status()).toEqual({ code: 200, body: { status: "unavailable" } });
      expired();
      expect(await status()).toEqual({ code: 200, body: { status: "expired" } });
      noTask();
      expect(await status()).toEqual({ code: 404, body: { status: "unknown" } });
    });
  });

  describe("wake", () => {
    const wake = async (
      query = "",
      headers: Record<string, string> = { "x-devbox-preview": "wake" },
    ) => {
      const res = await app.request(`http://devbox.example/preview/${ID}/wake${query}`, {
        method: "POST",
        headers,
      });
      return { code: res.status, body: await res.json(), res };
    };

    it("202 and one queued row for a stopped preview; only the target's name is used", async () => {
      dormant();
      const { code, body, res } = await wake(`?target=${encodeURIComponent("api/x?y=1")}`);
      expect({ code, body }).toEqual({ code: 202, body: { status: "waking" } });
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(appendPreviewWakeIfAbsent).toHaveBeenCalledTimes(1);
      expect(appendPreviewWakeIfAbsent.mock.calls[0]?.[0].payload).toMatchObject({
        mode: "resume",
        target_service: "api",
      });
    });

    it("202 without a second row while one is in flight", async () => {
      dormant();
      hasPendingPreviewWake.mockResolvedValue(true);
      expect((await wake()).code).toBe(202);
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("200 for a preview that runs", async () => {
      expect(await wake("?target=web")).toMatchObject({ code: 200, body: { status: "live" } });
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("202 and a repair when the running sandbox's service does not answer", async () => {
      isPortServing.mockResolvedValue(false);
      expect((await wake("?target=web")).code).toBe(202);
      expect(appendPreviewWakeIfAbsent.mock.calls[0]?.[0].payload.mode).toBe("repair");
    });

    it("503 with Retry-After at capacity", async () => {
      dormant();
      countPendingPreviewResumes.mockResolvedValue(5);
      const { code, body, res } = await wake();
      expect({ code, body }).toEqual({ code: 503, body: { status: "capacity" } });
      expect(res.headers.get("retry-after")).toBe("120");
    });

    it("404, 409 and 410 when nothing can come back", async () => {
      noTask();
      expect((await wake()).code).toBe(404);
      noPreview();
      expect((await wake()).code).toBe(409);
      expired();
      expect((await wake()).code).toBe(410);
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("a task that failed: 410 on every route, a page that says so, and no wake", async () => {
      dormant();
      hasFailedRound.mockResolvedValue(true);
      const page = await get(`/preview/${ID}`);
      expect(page.status).toBe(410);
      expect(await page.text()).toContain("A round of this task failed");
      expect((await get(`/preview/${ID}/svc/web`, HTML)).status).toBe(410);
      expect(await (await get(`/preview/${ID}/svc/web`)).json()).toEqual({ status: "failed" });
      expect(await (await get(`/preview/${ID}/status`)).json()).toEqual({ status: "failed" });
      expect(await wake()).toMatchObject({ code: 410, body: { status: "failed" } });
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });

    it("403 without the header, which a page on another site cannot send", async () => {
      dormant();
      expect(await wake("", {})).toMatchObject({ code: 403, body: { status: "forbidden" } });
      expect(getById).not.toHaveBeenCalled();
      expect(appendPreviewWakeIfAbsent).not.toHaveBeenCalled();
    });
  });
});
