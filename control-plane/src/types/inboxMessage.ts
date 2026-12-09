// CP → harness wire contract. CP writes one of these per inbox row to
// /workspace/.harness/inbox/<id>.json; the daemon reads it, dispatches on
// (source, kind), and never sees CP-side fields (status, task_id, etc).
//
// Keep this file pristine — it is the source of truth for what the daemon
// receives. CP-internal persistence concerns live in InboxRow (the repository
// layer), which extends InboxMessage with status/lease/timestamps.

// The daemon exits on any other kind. preview_wake is not a round of work:
// no integration creates it and no agent runs for it (see PreviewWakePayload).
export type InboxKind = "assignment" | "comment" | "review" | "ci_result" | "preview_wake";

// The source of every preview_wake row. No integration has this name, so the
// registry skips every hook and send for such a row.
export const PREVIEW_SOURCE = "preview";

// Identity CP stamps on every work payload. Both values are tasks columns
// (tasks.id, tasks.key); nothing is parsed from URLs.
export type TaskIdentity = {
  task_id: string;
  task_key: string;
};

// PR scope for GitHub-sourced rounds. The daemon's prompt uses repo to pick
// the right checkout for multi-repo tasks. null for Linear comments, which
// live on the agent session rather than any PR.
export type PrScope = {
  repo: string;
  pr_url: string;
};

export type ReviewPrScope = PrScope & {
  owner?: string;
  prNumber?: number;
};

export type AssignmentPayload = TaskIdentity & {
  title: string;
  description: string | null;
  external_url: string;
  // The delegation id (Linear: the agent session id). Matches the row's
  // reply_targets[0].id; daemon stamps it as the per-round `--target` for
  // emits.
  target_id: string;
};

export type CommentPayload = TaskIdentity & {
  // GH comment id stringified, or Linear activity UUID. Matches the row's
  // single reply_targets[0].id.
  target_id: string;
  body: string;
  // null for linear-sourced (agent-session) comments; PrScope for a code host's.
  pr: PrScope | null;
  // The diff anchor of an inline comment (a GitLab DiffNote), so "fix this"
  // arrives with a location. Absent on plain comments.
  path?: string;
  line?: number;
  // ISO-8601 creation time of the triggering comment. Display-only today —
  // the daemon dedups this comment out of the injected PR-discussion history
  // by id (see discussion_context.py's exclude_ids), not by this timestamp.
  created_at: string;
};

export type ReviewPayload = TaskIdentity & {
  review_body: { target_id: string; body: string };
  inline_comments: Array<{
    target_id: string;
    path: string;
    line: number;
    // Optional multi-line anchor; omitted when unavailable.
    start_line?: number;
    body: string;
  }>;
  // Always set — reviews are GitHub-only. New rows include owner/prNumber so
  // completion side effects can target the PR without depending on reply_targets;
  // optional for historical rows persisted before the fields existed.
  pr: ReviewPrScope;
  // Original reviewer login for best-effort review re-request after completion.
  // Optional for historical rows persisted before this field existed.
  reviewer_login?: string;
  // ISO-8601 submission time of the review (GitHub `submitted_at`).
  // Display-only today — the daemon dedups this review's own inline comments
  // out of the injected PR-discussion history by id (see discussion_context.py's
  // exclude_ids), not by this timestamp.
  created_at: string;
};

export type CiResultPayload = TaskIdentity & {
  // run id stringified — matches reply_targets[0].id
  target_id: string;
  workflow_name: string;
  workflow_path: string;
  // "success" | "failure" | "cancelled" | "skipped" | "timed_out" | ...
  conclusion: string;
  run_url: string;
  head_sha: string;
  head_branch: string;
  pr: PrScope;
};

// Asks the sandbox to bring the task's preview back. Queued by the preview
// link (PreviewService.wake), never by an integration, and it has no reply
// targets. The harness hands it to its plugins and marks it complete; the
// preview_ready event that follows is what the link waits for.
export type PreviewWakePayload = TaskIdentity & {
  requested_at: string;
  // resume: the sandbox was made again from the task's volume. repair: the
  // sandbox is the same one and a service in it has stopped answering.
  mode: "resume" | "repair";
  // The service the link was opened for; one the manifest names.
  target_service?: string;
};

// The wire contract. The payload is one of the per-kind types above; its
// integration builds it and core only stamps the task identity on it.
//
// Field roles:
//   id          — Synthetic uuidv7 PK assigned by CP at insert. The daemon
//                 reads it as the inbox file basename: `inbox/<id>.json`.
//                 Re-delegating a Linear assignment rotates this id on the
//                 existing assignment row so each fresh run gets a fresh
//                 daemon-visible identity while the logical task row and
//                 assignment external_id stay one-per-issue.
//   source      — Channel the round arrived on: the name of the integration
//                 that created it (linear, github, api).
//   kind        — Round shape; selects the daemon handler (assignment.py,
//                 comment.py, review.py).
//   external_id — Upstream identifier (GH comment/review id stringified,
//                 Linear activity UUID, Linear issue UUID for assignment, the task key for an API assignment;
//                 a new UUID for an API comment).
//                 Drives idempotency at CP's `(source, kind, external_id)` unique
//                 index AND flows through to event reply-target routing.
//   payload     — Kind-specific body. See the payload types above.
export type InboxMessage = {
  id: string;
  source: string;
  kind: InboxKind;
  external_id: string;
  payload: unknown;
};
