import type { Task } from "../db/schema";
import { logger } from "../logger";
import type { TaskRepository } from "../repositories/task.repository";
import { type PreviewManifest, parsePreviewManifest } from "../types/preview";
import type { SandboxManager } from "./sandboxManager.service";

// What a task's preview is right now. Worked out on each request from the
// task row and the sandbox, never stored:
//   unknown     — no such task.
//   unavailable — the task has never reported a preview.
//   live        — the task has a sandbox and it is running.
//   checking    — the task names a sandbox, and asking about it failed. It may
//                 well be running, so nothing is concluded yet.
//   stale       — the task names a sandbox that is gone. Its volume remains.
//   dormant     — the task has no sandbox. Its volume remains.
//   expired     — the volume is gone: there is nothing to bring back.
export type PreviewState =
  | { kind: "unknown" }
  | { kind: "unavailable"; task: Task }
  | { kind: "live"; task: Task; manifest: PreviewManifest; sandboxId: string }
  | { kind: "checking"; task: Task; manifest: PreviewManifest }
  | { kind: "stale"; task: Task; manifest: PreviewManifest; sandboxId: string }
  | { kind: "dormant"; task: Task; manifest: PreviewManifest }
  | { kind: "expired" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// How long a "this port is serving" answer is reused.
const READY_TTL_MS = 30_000;
const READY_CACHE_MAX = 256;

export type PreviewServiceOptions = {
  // config.preview.gatewayDomain.
  gatewayDomain: string;
  now?: () => number;
};

export class PreviewService {
  // "sandbox:port" → until when it is known to serve. Only a yes is kept:
  // the pages ask every few seconds while a service starts, and each answer
  // costs a call that also renews the sandbox. A no is never kept, so the
  // change to yes shows on the next ask.
  private readonly readyUntil = new Map<string, number>();
  // One call per sandbox and port at a time, however many pages are asking.
  private readonly inflight = new Map<string, Promise<boolean>>();
  private readonly now: () => number;

  constructor(
    private taskRepo: Pick<TaskRepository, "getById">,
    private sandboxManager: Pick<SandboxManager, "isSandboxAlive" | "isPortServing">,
    private opts: PreviewServiceOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  // Where the gateway serves a port of a sandbox. Built, never looked up: the
  // address is needed before the service listens.
  gatewayUrl(sandboxId: string, port: number): string {
    return `https://${sandboxId}-${port}.${this.opts.gatewayDomain}`;
  }

  // The port of a service the manifest names, or null. Nothing is ever sent
  // to a port the manifest does not name.
  resolveService(manifest: PreviewManifest, name: string): number | null {
    return manifest.services.find((s) => s.name === name)?.port ?? null;
  }

  // Whether a port of a live sandbox answers yet, so the browser is not sent
  // to an address that fails at the gateway.
  //
  // A timeout means the server was reached and the port is silent, as a dev
  // server is while it compiles: not ready. Any other error means the server
  // could not be asked at all: that counts as ready. A wrong yes shows a
  // gateway error the page retries through. A wrong no would hold a working
  // preview behind a spinner.
  async isServiceReady(sandboxId: string, port: number): Promise<boolean> {
    const key = `${sandboxId}:${port}`;
    const now = this.now();
    const until = this.readyUntil.get(key);
    if (until !== undefined && until > now) return true;

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const probe = (async () => {
      try {
        const serving = await this.sandboxManager.isPortServing(sandboxId, port);
        if (serving) this.readyUntil.set(key, now + READY_TTL_MS);
        return serving;
      } catch (err) {
        const timedOut = err instanceof Error && err.name === "TimeoutError";
        logger.info("preview port check failed", {
          event: "preview.port_check_failed",
          sandboxId,
          port,
          result: timedOut ? "timeout" : "unreachable_assumed_ready",
          message: err instanceof Error ? err.message : String(err),
        });
        return !timedOut;
      } finally {
        this.inflight.delete(key);
        if (this.readyUntil.size > READY_CACHE_MAX) this.dropExpired(now);
      }
    })();
    this.inflight.set(key, probe);
    return probe;
  }

  private dropExpired(now: number): void {
    for (const [key, until] of this.readyUntil) {
      if (until <= now) this.readyUntil.delete(key);
    }
  }

  // The task's preview state. Reads only: every GET is answered from this,
  // and a link that a chat client or a crawler fetches must change nothing.
  async getState(taskId: string): Promise<PreviewState> {
    // The id comes from the URL; anything but a UUID is no task.
    if (!UUID_RE.test(taskId)) return { kind: "unknown" };
    const task = await this.taskRepo.getById(taskId);
    if (!task) return { kind: "unknown" };

    const manifest = parsePreviewManifest(task.previewManifest);
    if (!manifest) return { kind: "unavailable", task };

    if (task.sandboxId) {
      try {
        if (await this.sandboxManager.isSandboxAlive(task.sandboxId)) {
          return { kind: "live", task, manifest, sandboxId: task.sandboxId };
        }
      } catch (err) {
        // The answer is not "gone". Acting on a failed question could start a
        // second sandbox for a task whose first is still running.
        logger.warn("preview: could not ask whether the sandbox is alive", {
          event: "preview.liveness_unknown",
          taskId,
          sandboxId: task.sandboxId,
          message: err instanceof Error ? err.message : String(err),
        });
        return { kind: "checking", task, manifest };
      }
      if (task.pvcName) return { kind: "stale", task, manifest, sandboxId: task.sandboxId };
      return { kind: "expired" };
    }
    if (task.pvcName) return { kind: "dormant", task, manifest };
    return { kind: "expired" };
  }
}
