import { config } from "../config";
import type { Task } from "../db/schema";
import { type Outbound, RetryableError } from "../integrations/outbound";
import type { PrRef } from "../integrations/types";
import { logger } from "../logger";
import type { InboxRepository, InboxRow } from "../repositories/inbox.repository";
import type { TaskRepository } from "../repositories/task.repository";
import type { AgentEmit, HarnessEvent } from "../types/harnessEvent";
import { parsePreviewManifest } from "../types/preview";
import type { BackgroundWork } from "./backgroundWork";
import type { IntegrationRegistry } from "./integrationRegistry";
import { previewRef } from "./previewLinks";
import type { ReplyHolds } from "./replyHolds";
import type { SandboxManager } from "./sandboxManager.service";
import type { SlackNotifierService } from "./slackNotifier.service";

// Outcome of dispatching a single event.
// - `ok`: handled; reconcileOne advances the cursor and goes on.
// - `dropped`: the event's send timed out or failed for good (logged).
//   reconcileOne advances past it and goes on to the task's next event.
// - `hold`: a send (or the owner's onPrOpened) failed before anything went out
//   (RetryableError); the hold is recorded in ReplyHolds. reconcileOne stops
//   this task's events BEFORE advancing the cursor, so the event is retried
//   until it is sent or fails for good.
// - `self_evict`: an owner-guarded write returned 0 rows — the lease was taken
//   over mid-tick — so reconcileOne must stop processing this task BEFORE
//   advancing the cursor (matching recordEventCursor's 0-row return).
// - `abort`: a DURABLE event (pr_opened) carried an inbox_id this task does not
//   own — a cross-task leak (a sibling's event in our stream, or our own daemon
//   emitting a foreign id). reconcileOne halts this task's stream WITHOUT
//   advancing the cursor and WITHOUT applying the side effect. We deliberately
//   stop-and-alarm rather than skip-and-continue, so a foreign event is visible
//   and cannot trigger a side effect.
export type DispatchResult = "ok" | "dropped" | "hold" | "self_evict" | "abort";

// Replaces taskState.service.ts + taskStateHandlers.ts. Flat switch on
// event.type — each case applies a side effect the same way the old handlers
// did, just driven by events instead of state transitions.
//
// At-least-once dispatch semantics: the cursor advances AFTER handle()
// completes. A crash between a side-effect and the cursor commit re-fires the
// event on the next reconcile tick. completed's side effects are idempotent or
// run only on markResponded's first transition. pr_opened's onPrOpened is
// idempotent; its onboarding comment and assignee mirror run on every dispatch
// until the PR is recorded, so they can repeat.
export class EventDispatcher {
  constructor(
    private taskRepo: TaskRepository,
    private inboxRepo: InboxRepository,
    private sandboxManager: SandboxManager,
    private slackNotifier: Pick<SlackNotifierService, "notifyTerminal">,
    private registry: Pick<IntegrationRegistry, "for" | "onPrOpenedOnHost" | "onPreviewReady">,
    private holds: ReplyHolds,
    private background: Pick<BackgroundWork, "track">,
    // Set when previews are on (config.preview): the base of the links that
    // are published. A parameter, so a test turns previews on without
    // replacing the config module.
    private preview: { publicBaseUrl: string } | null = null,
  ) {}

  async handle(event: HarnessEvent, task: Task): Promise<DispatchResult> {
    try {
      return await this.apply(event, task);
    } catch (err) {
      // The owner's onPrOpened failed before anything was sent: hold on the
      // task's own integration. deliver holds on the round's integration itself.
      if (!(err instanceof RetryableError)) throw err;
      // Only pr_opened's onPrOpened raises it here, and that event has a round.
      if (event.type !== "pr_opened") throw err;
      this.holds.hold(task.id, event, task.source, err);
      return "hold";
    }
  }

  private async apply(event: HarnessEvent, task: Task): Promise<DispatchResult> {
    // event.inbox_id is sandbox-written; resolve it task-scoped. A null row
    // means this task's event stream is carrying an event whose inbox row it
    // does NOT own — a cross-task LEAK (a sibling's event in our stream, our own
    // daemon emitting a foreign id, or a PVC hydrated from a snapshot that still
    // held another task's `.harness`). Halt the whole reconcile (return "abort")
    // instead of dropping-this-event-and-continuing: we must never apply a
    // foreign side effect (for example, appending another task's PR URL). The task
    // intentionally halts and re-logs each tick until an operator investigates.
    // Pair this record with `crossed_sandbox_binding` using taskId and sandboxId
    // to determine how the streams crossed.
    let inboxRow: InboxRow | null = null;
    // The assignment id of the run this event belongs to, read with the row:
    // its hooks' isCurrent() compares the task's assignment id with it.
    let runId: string | null = null;
    if (event.inbox_id) {
      const found = await this.inboxRepo.getByIdForTask(event.inbox_id, task.id);
      if (!found && event.type === "preview_ready") {
        // This id is a plugin's input, and nothing is done with a preview's
        // round: a wrong one must not halt the task. The report is stored as
        // one made outside any round.
        logger.warn("preview_ready names a round this task does not have; storing it without", {
          event: "preview.ready",
          taskId: task.id,
          seq: event.seq,
          inboxId: event.inbox_id,
        });
      } else if (!found) {
        logger.error("cross_task_leak_detected: event.inbox_id does not belong to this task", {
          event: "cross_task_leak_detected",
          taskId: task.id,
          taskExternalId: task.externalId,
          sandboxId: task.sandboxId,
          podId: config.podId,
          foreignInboxId: event.inbox_id,
          seq: event.seq,
          eventType: event.type,
          // PR coordinates when the leaked event is the durable pr_opened.
          ...(event.type === "pr_opened"
            ? { repo: event.repo, prUrl: event.pr_url, branch: event.branch }
            : {}),
        });
        return "abort";
      }
      if (found) {
        inboxRow = found.row;
        runId = found.assignmentId;
      }
    }
    switch (event.type) {
      // Agent emits → labelled, then delivered by the round's integration
      // (routed by round.source, not task.source) to the target named by
      // event.target_id. A Linear outage therefore holds only Linear rounds'
      // messages, never a GitHub round's.
      case "agent_thought":
      case "agent_action":
      case "agent_response":
      case "agent_error":
        return this.deliver(event, inboxRow, task);

      case "pr_opened": {
        const pr = { url: event.pr_url, repo: event.repo, branch: event.branch };
        // A PR not yet on the task (the URL test appendPrUrl's firstTime uses)
        // goes to the integration of its code host first: GitHub's posts the
        // onboarding comment and assigns the PR, GitLab's posts its note. The
        // comment is posted (awaited, under the hook's timeout), and the
        // assignee started, before appendPrUrl records the PR, so a crash
        // before the record replays the event and repeats both. The assignee
        // runs in BackgroundWork and isn't awaited (that would stall the
        // tick), so it is best-effort: a crash while it is still running,
        // after the record, is not retried. Once recorded, a replay skips
        // both, so a held onPrOpened, retried every tick, doesn't post again. An owner that lost its lease finds
        // out only at appendPrUrl, after posting, and the new owner posts
        // again. A repeated help comment is acceptable.
        const isNew = !(
          Array.isArray(task.prUrls) && task.prUrls.some((p) => p?.url === event.pr_url)
        );
        if (isNew) await this.registry.onPrOpenedOnHost(task, runId, pr);
        // appendPrUrl is owner-guarded; a 0-row return means the lease was
        // taken over (stale-lease takeover). Self-evict BEFORE onPrOpened and
        // before the cursor advance — a sibling pod now owns this task.
        const [appended] = await this.taskRepo.appendPrUrl({
          taskId: task.id,
          ownerId: config.podId,
          prUrl: event.pr_url,
          repo: event.repo,
          branch: event.branch,
          commitSha: event.commit_sha,
        });
        if (!appended) {
          logger.warn("appendPrUrl returned 0 rows (lease lost); self-evicting", {
            taskId: task.id,
            prUrl: event.pr_url,
          });
          return "self_evict";
        }
        // A pull request that opens after the task reported its preview, which
        // is the usual order, gets the link now. Once, when the PR is recorded
        // and before the owner's onPrOpened, which can hold the event.
        if (this.preview && appended.firstTime && task.previewReadyAt) {
          const manifest = parsePreviewManifest(task.previewManifest);
          if (manifest) {
            this.registry.onPreviewReady(
              task,
              runId,
              previewRef(task.id, manifest, this.preview.publicBaseUrl),
              { firstTime: false, prs: [pr] },
            );
          }
        }
        // The owner's onPrOpened (Linear: attach the PR to the issue) runs on
        // every dispatch and is idempotent. Unlike other hooks, its
        // RetryableError escapes to handle(), which holds pr_opened.
        await this.registry.for(task.source).onPrOpened(task, runId, pr, appended.firstTime);
        break;
      }

      case "completed": {
        // Bare terminal marker — the user-facing message already went out via
        // the preceding agent_response / agent_error emit. Mark the inbox row
        // responded so the reaper guard clears and the sandbox can be freed.
        // No inbox row → nothing to mark. `marked` is true only on the FIRST
        // transition (a re-fire on cursor-replay returns false), which gates
        // at-most-once completion side effects below.
        if (!inboxRow) break;
        const outcome = event.status ?? null;
        const marked = await this.markInboxResponded(inboxRow, outcome);
        // The round's integration finishes it (Linear: the run archive; GitHub:
        // the review re-request), detached: the archive is an in-sandbox
        // command (~tens of seconds), run only if the hook asks for it while
        // the sandbox is still alive (it lives until the idle reaper).
        const sandboxId = task.sandboxId;
        this.registry
          .for(inboxRow.source)
          .onRoundFinished(task, inboxRow, runId, outcome, marked, async () =>
            sandboxId ? this.sandboxManager.extractArchive(sandboxId) : null,
          );
        // Slack completion update to the configured channel.
        // Assignment-only (the top-level task, not comment/review rounds) and
        // gated on the first inbox transition so a cursor-replay can't double-
        // post. Detached: a Slack outage (or the assignee lookup for its
        // mention) must not stall the dispatch loop. The notifier no-ops when
        // Slack is disabled or the task isn't from Linear.
        if (marked && inboxRow.kind === "assignment") {
          this.background.track(
            task.id,
            "slack",
            this.slackNotifier
              .notifyTerminal(task, event.status ?? "completed")
              .catch((err) => logErr("slack completion notify failed", err, { taskId: task.id })),
          );
        }
        break;
      }

      case "preview_ready": {
        // With preview off, a sandbox that reports one is ignored: nothing
        // would serve the link, and the task must not look as if it had one.
        if (!this.preview) {
          logger.info("preview_ready ignored: preview is off", {
            event: "preview.ready",
            status: "skipped",
            taskId: task.id,
            seq: event.seq,
          });
          break;
        }
        // Owner-guarded like appendPrUrl: 0 rows means the lease was taken
        // over, so stop before the cursor advances. A replay of the event
        // writes the same manifest again and keeps the first ready time.
        const [saved] = await this.taskRepo.setPreviewReady({
          taskId: task.id,
          ownerId: config.podId,
          manifest: event.manifest,
        });
        if (!saved) {
          logger.warn("setPreviewReady returned 0 rows (lease lost); self-evicting", {
            event: "preview.ready",
            status: "self_evict",
            taskId: task.id,
            seq: event.seq,
          });
          return "self_evict";
        }
        logger.info("preview_ready stored", {
          event: "preview.ready",
          status: "ok",
          taskId: task.id,
          seq: event.seq,
          firstTime: saved.firstTime,
          services: event.manifest.services.map((s) => s.name),
        });
        // Publish the link: on the task's first report, and again only when
        // what is published changed, which is when the primary service did or
        // notes came or went. A sandbox reports each time its services come
        // up, and the links hold the task's id, so most reports change
        // nothing that was published.
        const base = this.preview.publicBaseUrl;
        const preview = previewRef(task.id, event.manifest, base);
        const before = parsePreviewManifest(task.previewManifest);
        const changed =
          !before || JSON.stringify(previewRef(task.id, before, base)) !== JSON.stringify(preview);
        if (saved.firstTime || changed) {
          this.registry.onPreviewReady(task, runId, preview, {
            firstTime: saved.firstTime,
            prs: prRefs(task.prUrls),
          });
        }
        break;
      }

      default: {
        const _exhaustive: never = event;
        void _exhaustive;
        logger.warn("Unknown event type", {
          taskId: task.id,
          eventType: (event as { type: string }).type,
        });
      }
    }
    return "ok";
  }

  // Delivers one agent emit to one thread: looks up the target on the inbox
  // row's reply_targets[] by target_id, labels the emit, and hands both to the
  // round's integration, which decides where (or whether) it shows up. Core
  // never checks what an integration can show. A disabled integration's send
  // is skipped and counts as sent. The send runs under the registry's send
  // timeout. A RetryableError (nothing was sent) holds the event on the
  // round's integration; a timeout or any other failure is logged and the
  // event dropped.
  private async deliver(
    event: AgentEmit,
    inboxRow: InboxRow | null,
    task: Task,
  ): Promise<DispatchResult> {
    if (!inboxRow) {
      logger.warn(`${event.type} references missing inbox row`, {
        taskId: task.id,
        inboxId: event.inbox_id,
      });
      return "ok";
    }
    const target = inboxRow.reply_targets.find((t) => t.id === event.target_id);
    if (!target) {
      logger.warn(`${event.type} target_id not in reply_targets`, {
        taskId: task.id,
        inboxId: inboxRow.id,
        targetId: event.target_id,
      });
      return "ok"; // cursor still advances — drop
    }

    try {
      return await this.registry
        .for(inboxRow.source)
        .deliver(inboxRow, target, labelAgentEmit(event, inboxRow), {
          taskId: task.id,
          eventType: event.type,
        });
    } catch (err) {
      // Nothing was sent: the event holds on the round's integration.
      if (!(err instanceof RetryableError)) throw err;
      this.holds.hold(task.id, event, inboxRow.source, err);
      return "hold";
    }
  }

  // Marks the inbox row's round done (status → 'responded') for the
  // completed terminal event, so the reaper guard clears and the
  // sandbox can be freed. Idempotent: an already-responded row is skipped, and
  // markResponded's owner + status guards make a re-fire / stale-lease takeover
  // a 0-row no-op.
  //
  // This never posts to Linear — the user-visible message already went out on
  // the preceding agent_response / agent_error generic emit. It only advances
  // CP's own state.
  // Returns true iff THIS call transitioned the row to 'responded' (0-row
  // no-ops and already-responded re-fires return false). Callers use the
  // return as a first-transition gate for at-most-once side effects (the
  // Slack completion notify, and onRoundFinished's firstTransition).
  private async markInboxResponded(inboxRow: InboxRow, outcome: string | null): Promise<boolean> {
    if (inboxRow.status === "responded") return false; // already done — idempotent re-fire
    try {
      const marked = await this.inboxRepo.markResponded({
        inboxId: inboxRow.id,
        ownerId: config.podId,
        outcome,
      });
      if (marked.length === 0) {
        // 0 rows = owner mismatch (lease lost mid-tick). status stays
        // pre-'responded'; the reaper guard keeps the sandbox pinned until a
        // sibling pod re-fires the event.
        logger.warn("markResponded returned 0 rows: lease lost; inbox row not advanced", {
          inboxId: inboxRow.id,
        });
        return false;
      }
      return true;
    } catch (err) {
      logErr("markResponded failed", err);
      // status stays pre-'responded'; the reaper guard keeps the sandbox alive.
      // User-recoverable via a follow-up comment.
      return false;
    }
  }
}

// The task's pull requests, from its untyped pr_urls column.
function prRefs(raw: unknown): PrRef[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((p) =>
    p && typeof p.url === "string" && p.url
      ? [{ url: p.url, repo: String(p.repo ?? ""), branch: String(p.branch ?? "") }]
      : [],
  );
}

// What an agent emit is, as the integration sees it. A non-retryable
// agent_error relies on the harness contract: on an assignment its body is the
// user-safe summary (_format_completion_body); on a comment, review or CI round
// it carries exception text (_emit_round_failure). Neither marks the row failed
// nor writes a task_event: the following `completed` marks it responded.
function labelAgentEmit(event: AgentEmit, round: InboxRow): Outbound {
  switch (event.type) {
    case "agent_response":
      return { type: "reply", body: event.body };
    case "agent_thought":
      return { type: "progress", kind: "thought", body: event.body };
    case "agent_action":
      return { type: "progress", kind: "action", body: event.body };
    case "agent_error":
      // A retried assignment attempt; the final failure arrives through failTask.
      if (event.retryable_assignment_failure) {
        return { type: "progress", kind: "error", body: event.body };
      }
      return round.kind === "assignment"
        ? { type: "failure", cause: "round_failed", round, summary: event.body }
        : { type: "failure", cause: "round_failed", round, detail: event.body };
  }
}

// Untrusted values (e.g. sandbox-written pr_url) belong in `meta`, never in
// `msg`: metadata is JSON-stringified by the logger while the message is
// emitted raw, so a newline in an interpolated message would forge log lines.
function logErr(msg: string, err: unknown, meta: Record<string, unknown> = {}): void {
  const e = err instanceof Error ? err : new Error(String(err));
  logger.error(msg, { ...meta, message: e.message, stack: e.stack });
}
