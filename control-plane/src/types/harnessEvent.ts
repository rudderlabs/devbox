// CP-facing event surface. The daemon appends these (one JSON object per line)
// to /workspace/.harness/events.jsonl; CP reads them via a per-task cursor.
//
// Two categories:
//  - Generic agent emits (agent_thought / agent_action / agent_response /
//    agent_error): the dispatcher labels each and hands it to the round's
//    integration.
//  - Structural events (pr_opened, completed): source-independent CP-side
//    state changes.
// Generic agent emits. All four share one shape, parametrized over `type` so
// `Extract<HarnessEvent, { type: "agent_X" }>` still narrows correctly at call
// sites.
//
// `target_id` is always present and matches an inbox row's reply_targets[]
// entry:
//   - assignment: the delegation id (AssignmentPayload.target_id; Linear's
//     is the agent session id)
//   - comment: the GH comment id (CommentPayload.target_id)
//   - review: a review_body or inline-comment target_id (the agent picks one
//     per item for response; for thought/action it conventionally targets
//     the primary item — the first reply_target).
import type { PreviewManifest } from "./preview";

type AgentEmitOf<T extends string> = {
  seq: number;
  ts: string;
  type: T;
  inbox_id: string;
  target_id: string;
  body: string;
};

export type AgentEmit =
  | AgentEmitOf<"agent_thought">
  | AgentEmitOf<"agent_action">
  | AgentEmitOf<"agent_response">
  // retryable_assignment_failure: one failed assignment attempt. The daemon
  // exits and the control plane retries the sandbox from the preserved inbox;
  // the final failure, if any, arrives through failTask.
  // The harness also marks a failed security-mode run's completion message with
  // `completion_message: true`; the validator picks the length cap by it and drops it.
  | (AgentEmitOf<"agent_error"> & { retryable_assignment_failure?: boolean });

export type HarnessEvent =
  | AgentEmit
  // Structural events — CP state changes regardless of source.
  | {
      seq: number;
      ts: string;
      type: "pr_opened";
      inbox_id: string;
      repo: string;
      pr_url: string;
      branch: string;
      commit_sha: string;
    }
  | {
      seq: number;
      ts: string;
      type: "completed";
      inbox_id: string;
      // Bare terminal marker — signals "this inbox row is processed" so CP can
      // mark it responded and the reaper can free the sandbox. The user-facing
      // message rides on the preceding agent_response / agent_error emit, not
      // here. `kind`-specific side effects (e.g. assignment → run archive upload)
      // are derived from the loaded inbox row's `kind`, not the event.
      // `status` is stored as the round's `inbox.outcome`. Optional because
      // comment/review rounds don't carry one (only assignment does).
      status?: "completed" | "partial_failure" | "no_action" | "failed";
    }
  | {
      seq: number;
      ts: string;
      type: "preview_ready";
      // The round the sandbox was working on when its services came up.
      // Absent when it reports outside any round.
      inbox_id?: string;
      // What the sandbox serves. Checked when the event is read
      // (parsePreviewManifest): a manifest that does not fit drops the event.
      manifest: PreviewManifest;
    };
