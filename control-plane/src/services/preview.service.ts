import type { Task } from "../db/schema";
import { logger } from "../logger";
import type { InboxRepository } from "../repositories/inbox.repository";
import type { TaskRepository } from "../repositories/task.repository";
import { type PreviewManifest, parsePreviewManifest } from "../types/preview";
import type { SandboxManager } from "./sandboxManager.service";

// What a task's preview is right now. Worked out on each request from the
// task row and the sandbox, never stored:
//   unknown     — no such task.
//   unavailable — the task has never reported a preview.
//   live        — the task has a sandbox and it is running: the server says
//                 so, and its pod has not ended.
//   checking    — the task names a sandbox, and asking about it failed. It may
//                 well be running, so nothing is concluded yet.
//   waking      — a wake is queued and no sandbox has been handed it yet.
//                 The task can still name a sandbox that is gone
//                 (`deadSandboxId`): the wake waits for that one.
//   stale       — the task names a sandbox that is gone, or whose pod has
//                 ended. Its volume remains.
//   dormant     — the task has no sandbox. Its volume remains.
//   failed      — a round of the task failed: its assignment, or a comment,
//                 review or CI round. Its preview is not brought back: the
//                 failed round's file can still be in the inbox on the
//                 volume, a new sandbox there would run it again, and a link
//                 visit, which asks for no login, must not be able to start
//                 that. This also refuses a task whose failed round left no
//                 file, which is the safe side.
//   expired     — the volume is gone: there is nothing to bring back. Either
//                 the task names none, or its last wake found none. The
//                 volume's name stays on the task either way: a task with no
//                 volume name is provisioned afresh on its next round.
export type PreviewState =
  | { kind: "unknown" }
  | { kind: "unavailable"; task: Task }
  | { kind: "live"; task: Task; manifest: PreviewManifest; sandboxId: string }
  | { kind: "checking"; task: Task; manifest: PreviewManifest }
  | { kind: "waking"; task: Task; manifest: PreviewManifest; deadSandboxId?: string }
  | { kind: "stale"; task: Task; manifest: PreviewManifest; sandboxId: string }
  | { kind: "dormant"; task: Task; manifest: PreviewManifest }
  | { kind: "failed"; task: Task }
  | { kind: "expired" };

// What a wake request did:
//   already_live   — the preview runs; nothing was queued.
//   woken          — a wake was queued.
//   already_waking — one was in flight already, or the sandbox could not be
//                    asked about; nothing was queued.
//   capacity       — too many previews wait for a sandbox; nothing was queued.
//   unknown, unavailable, failed, expired — the state says no preview can
//                    come back.
export type WakeResult =
  | "already_live"
  | "woken"
  | "already_waking"
  | "capacity"
  | "unknown"
  | "unavailable"
  | "failed"
  | "expired";

// A repair is not queued within this long of the task's last wake. A page
// asks for one on each load, and a stack that a wake has just started, or
// that a repair is restarting, takes minutes to answer: a repair then would
// restart it again and it would never come up.
const REPAIR_SPACING_MS = 5 * 60_000;
// The reason InboxService gives a row it dead-letters for a missing volume.
const WORKSPACE_MISSING = "workspace_missing";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// How long a "this port is serving" answer is reused.
const READY_TTL_MS = 30_000;
const READY_CACHE_MAX = 256;

export type PreviewServiceOptions = {
  // config.preview.gatewayDomain.
  gatewayDomain: string;
  // config.preview.maxConcurrentResumes.
  maxConcurrentResumes: number;
  now?: () => number;
};

export class PreviewService {
  // "sandbox:port" → until when it is known to serve. Only a yes is kept:
  // the pages ask every few seconds while a service starts, and each answer
  // costs a call to the server. A no is never kept, so the
  // change to yes shows on the next ask.
  private readonly readyUntil = new Map<string, number>();
  // One call per sandbox and port at a time, however many pages are asking.
  private readonly inflight = new Map<string, Promise<boolean>>();
  private readonly now: () => number;

  constructor(
    private taskRepo: Pick<TaskRepository, "getById" | "clearStaleSandboxForPreviewWake">,
    private inboxRepo: Pick<
      InboxRepository,
      | "hasPendingPreviewWake"
      | "appendPreviewWakeIfAbsent"
      | "countPendingPreviewResumes"
      | "lastPreviewWake"
      | "hasFailedRound"
    >,
    private sandboxManager: Pick<
      SandboxManager,
      "isSandboxAlive" | "isPortServing" | "killSandbox"
    >,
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

    let staleSandboxId: string | null = null;
    let unsure = false;
    if (task.sandboxId) {
      try {
        if (await this.sandboxManager.isSandboxAlive(task.sandboxId)) {
          return { kind: "live", task, manifest, sandboxId: task.sandboxId };
        }
        staleSandboxId = task.sandboxId;
      } catch (err) {
        // The answer is not "gone". Acting on a failed question could start a
        // second sandbox for a task whose first is still running.
        logger.warn("preview: could not ask whether the sandbox is alive", {
          event: "preview.liveness_unknown",
          taskId,
          sandboxId: task.sandboxId,
          message: err instanceof Error ? err.message : String(err),
        });
        unsure = true;
      }
    }
    // A wake that waits for its sandbox. A delivered one has a sandbox, and
    // was answered above as live.
    if (await this.inboxRepo.hasPendingPreviewWake(taskId)) {
      return {
        kind: "waking",
        task,
        manifest,
        ...(staleSandboxId ? { deadSandboxId: staleSandboxId } : {}),
      };
    }
    if (unsure) return { kind: "checking", task, manifest };
    if (!task.pvcName) return { kind: "expired" };
    // The last wake was dead-lettered because the volume was not there.
    const lastWake = await this.inboxRepo.lastPreviewWake(taskId);
    if (lastWake?.status === "failed" && lastWake.failureReason === WORKSPACE_MISSING) {
      return { kind: "expired" };
    }
    if (await this.inboxRepo.hasFailedRound(taskId)) return { kind: "failed", task };
    if (staleSandboxId) return { kind: "stale", task, manifest, sandboxId: staleSandboxId };
    return { kind: "dormant", task, manifest };
  }

  // Asks for the task's preview to be brought back. The only thing here that
  // changes anything, and only POST /wake calls it.
  //
  // A stopped preview (dormant or stale) gets a wake in resume mode. The
  // queued row is all it takes: a task with a pending row and no sandbox is
  // claimed, and its sandbox made again from the volume, like a task that got
  // a comment. Each such wake starts a sandbox, so they are capped over all
  // tasks. The count and the insert are two statements, so requests at the
  // same moment can pass the cap by a few, as the sandbox cap itself can.
  //
  // A running preview needs nothing, unless `targetService` names a service
  // of the manifest whose port does not answer: that gets a wake in repair
  // mode, delivered to the same sandbox. It starts no sandbox and is not
  // capped.
  async wake(taskId: string, targetService?: string): Promise<WakeResult> {
    const state = await this.getState(taskId);
    let mode: "resume" | "repair" = "resume";
    let target: string | undefined;
    switch (state.kind) {
      case "unknown":
      case "unavailable":
      case "failed":
      case "expired":
        return this.wakeResult(taskId, state.kind, state.kind);
      case "waking":
        // The queued wake waits for a sandbox that is gone. Taking that one
        // off the task is all it needs: the row is there already.
        if (state.deadSandboxId) {
          const dropped = await this.dropDeadSandbox(taskId, state.deadSandboxId);
          return this.wakeResult(taskId, "already_waking", state.kind, { dropped });
        }
        return this.wakeResult(taskId, "already_waking", state.kind);
      case "checking":
        return this.wakeResult(taskId, "already_waking", state.kind);
      case "live": {
        const port = targetService ? this.resolveService(state.manifest, targetService) : null;
        if (port === null || (await this.isServiceReady(state.sandboxId, port))) {
          return this.wakeResult(taskId, "already_live", state.kind);
        }
        const last = await this.inboxRepo.lastPreviewWake(taskId);
        if (last && this.now() - last.at.getTime() < REPAIR_SPACING_MS) {
          return this.wakeResult(taskId, "already_waking", state.kind, { tooSoon: true });
        }
        mode = "repair";
        target = targetService;
        break;
      }
      case "stale":
      case "dormant":
        // Only a name the manifest has is passed on to the sandbox.
        if (targetService && this.resolveService(state.manifest, targetService) !== null) {
          target = targetService;
        }
        break;
    }

    if (mode === "resume") {
      const waiting = await this.inboxRepo.countPendingPreviewResumes();
      if (waiting >= this.opts.maxConcurrentResumes) {
        return this.wakeResult(taskId, "capacity", state.kind, { waiting });
      }
    }

    // Nothing is queued against a task that still names its old sandbox, or
    // that may have a new one already; the page asks again.
    if (state.kind === "stale" && !(await this.dropDeadSandbox(taskId, state.sandboxId))) {
      return this.wakeResult(taskId, "already_waking", state.kind, { lostRace: true });
    }

    const at = this.now();
    const inserted = await this.inboxRepo.appendPreviewWakeIfAbsent({
      taskId,
      externalId: `preview-wake:${taskId}:${at}`,
      payload: {
        task_id: state.task.id,
        task_key: state.task.key,
        requested_at: new Date(at).toISOString(),
        mode,
        ...(target ? { target_service: target } : {}),
      },
    });
    return this.wakeResult(taskId, inserted ? "woken" : "already_waking", state.kind, {
      mode,
      ...(target ? { targetService: target } : {}),
    });
  }

  // Stops a sandbox that no longer runs and takes it off the task, so the
  // task is claimed and its sandbox made again from the volume. False when
  // nothing was taken off: the stop failed, or the task loop or another wake
  // got there first.
  //
  // The stop comes first. The server can still hold a sandbox whose pod has
  // ended, and can start that pod again later. A new sandbox made meanwhile
  // would then share the volume with it. A sandbox the server no longer knows
  // needs no stop, and killSandbox returns for it.
  private async dropDeadSandbox(taskId: string, sandboxId: string): Promise<boolean> {
    try {
      await this.sandboxManager.killSandbox(sandboxId);
    } catch (err) {
      logger.warn("preview: could not stop the dead sandbox; the wake waits", {
        event: "preview.dead_sandbox_kill_failed",
        taskId,
        sandboxId,
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    const cleared = await this.taskRepo.clearStaleSandboxForPreviewWake({ taskId, sandboxId });
    return cleared.length > 0;
  }

  private wakeResult(
    taskId: string,
    result: WakeResult,
    state: PreviewState["kind"],
    fields: Record<string, unknown> = {},
  ): WakeResult {
    logger.info("preview wake requested", {
      event: "preview.wake_requested",
      taskId,
      state,
      result,
      ...fields,
    });
    return result;
  }
}
