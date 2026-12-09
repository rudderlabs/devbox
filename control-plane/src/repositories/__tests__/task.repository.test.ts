import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { sql } from "drizzle-orm";
import type { HarnessEvent } from "../../types/harnessEvent";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://devbox:devbox@localhost:5432/devbox";

mock.module("../../config", () => ({
  config: { databaseUrl: TEST_DATABASE_URL },
}));

const { db, schema } = await import("../../db");
const { TaskRepository } = await import("../task.repository");
const { InboxRepository } = await import("../inbox.repository");
const { validateHarnessEvent } = await import("../../services/sandboxManager.service");
const { TaskEventRepository, insertCpEvent } = await import("../taskEvent.repository");
const { migrate } = await import("drizzle-orm/bun-sql/migrator");

const repo = new TaskRepository();

// Every task source this build knows; claimNext and listInFlightOwnedBy filter on it.
const ALL_SOURCES: ("linear" | "api")[] = ["linear", "api"];

const linearTarget = (targetId: string) => ({
  id: targetId,
  spec: { kind: "linear_session" as const },
});

const assignmentPayload = {
  title: "Fix auth",
  description: "desc",
  task_key: "ISS-1",
  external_url: "https://linear.app/x/issue/ISS-1",
  target_id: "agent-session-1",
};

const assignmentContent = {
  title: "Fix auth",
  description: "desc",
  external_url: "https://linear.app/x/issue/ISS-1",
  target_id: "agent-session-1",
};

// A Linear `created` through assign: issue-1 / ISS-1. The delegation (agent
// session) defaults to assignmentContent's target_id.
const assignLinear = (
  o: { session?: string; title?: string; url?: string; key?: string; flags?: string[] } = {},
) =>
  repo.assign({
    source: "linear",
    externalId: "issue-1",
    key: { hint: o.key ?? "ISS-1" },
    title: o.title ?? "Fix auth",
    description: "desc",
    flags: o.flags ?? [],
    url: () => o.url ?? "https://linear.app/x/issue/ISS-1",
    target: () => linearTarget(o.session ?? "agent-session-1"),
  });

// Inserts a bare tasks row directly. Returns the synthetic id.
async function insertTask(overrides: Record<string, unknown> = {}): Promise<{ id: string }> {
  const [row] = await db
    .insert(schema.tasks)
    .values({
      source: (overrides.source as "linear" | "api") ?? "linear",
      externalId: (overrides.externalId as string) ?? `ext-${crypto.randomUUID()}`,
      key: (overrides.key as string) ?? `T-${crypto.randomUUID()}`,
      createdBy: (overrides.createdBy as string | null) ?? null,
      title: (overrides.title as string) ?? "t",
      externalUrl: (overrides.externalUrl as string) ?? "https://linear.app/x/issue/T-1",
      ownerId: (overrides.ownerId as string | null) ?? null,
      heartbeatAt: (overrides.heartbeatAt as Date | null) ?? null,
      sandboxId: (overrides.sandboxId as string | null) ?? null,
      pvcName: (overrides.pvcName as string | null) ?? null,
      lastObservedEventSeq: (overrides.lastObservedEventSeq as number | undefined) ?? 0,
      metadata: sql`${JSON.stringify(overrides.metadata ?? {})}::text::jsonb`,
    })
    .returning({ id: schema.tasks.id });
  if (!row) throw new Error("insert returned no row");
  return row;
}

// Inserts an inbox row for `taskId`. Defaults to a 'pending' row (so the task
// is claimable). `status` + `updatedAtSecondsAgo` let the reaper tests stage a
// terminal, suitably-aged row.
async function insertInboxRow(
  taskId: string,
  overrides: {
    externalId?: string;
    replyTargets?: unknown;
    status?: string;
    updatedAtSecondsAgo?: number;
  } = {},
): Promise<{ id: string }> {
  const replyTargets = overrides.replyTargets ?? [linearTarget("sess-x")];
  const updatedAt =
    overrides.updatedAtSecondsAgo !== undefined
      ? sql`now() - (${`${overrides.updatedAtSecondsAgo} seconds`})::interval`
      : sql`now()`;
  const [row] = await db.execute<{ id: string }>(sql`
    INSERT INTO inbox (task_id, source, kind, external_id, payload, reply_targets, status, updated_at)
         VALUES (${taskId}, 'linear', 'assignment', ${overrides.externalId ?? `inb-${crypto.randomUUID()}`},
                 ${JSON.stringify(assignmentPayload)}::text::jsonb, ${JSON.stringify(replyTargets)}::text::jsonb,
                 ${overrides.status ?? "pending"}, ${updatedAt})
    RETURNING id;
  `);
  if (!row) throw new Error("inbox insert returned no row");
  return row as { id: string };
}

describe("TaskRepository", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "./drizzle" });
  });

  beforeEach(async () => {
    await db.execute(
      sql`TRUNCATE TABLE task_events, inbox, tasks, api_tokens RESTART IDENTITY CASCADE`,
    );
    await db.execute(sql`ALTER SEQUENCE api_task_key_seq RESTART`);
  });

  describe("assign (Linear created)", () => {
    it("inserts task + inbox row in one tx; a fresh insert is created", async () => {
      const result = await assignLinear({ session: "sess-1", flags: ["FAST_PATH"] });

      expect(result.result).toBe("created");

      const tasks = await db.select().from(schema.tasks);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.title).toBe("Fix auth");
      expect(tasks[0]?.externalUrl).toBe("https://linear.app/x/issue/ISS-1");
      expect(tasks[0]?.metadata).toEqual({ experimentalFlags: ["FAST_PATH"] });

      const inboxRows = await db.execute<{ kind: string; reply_targets: unknown }>(
        sql`SELECT kind, reply_targets FROM inbox`,
      );
      expect(inboxRows).toHaveLength(1);
      expect(inboxRows[0]?.kind).toBe("assignment");
    });

    it("sets tasks.key on insert and never changes it on conflict", async () => {
      const first = await assignLinear({ session: "sess-1" });
      // The issue moved team: new URL, new identifier. The stored key stays.
      await assignLinear({
        session: "sess-2",
        key: "XYZ-9",
        url: "https://linear.app/x/issue/XYZ-9",
      });
      const row = await repo.getById(first.id);
      expect({ key: row?.key, createdBy: row?.createdBy }).toEqual({
        key: "ISS-1",
        createdBy: null,
      });
    });

    it("a redelivery is a duplicate; inbox INSERT is a no-op; existing reply_targets persist", async () => {
      await assignLinear({ session: "sess-1" });

      // Seed a durable retry budget on the existing row. A duplicate `created`
      // redelivery must PRESERVE it — a blind overwrite would silently reset
      // the sandbox-retry cap.
      await db.execute(sql`
        UPDATE tasks SET metadata = '{"retryCount":2}'::jsonb WHERE external_id = 'issue-1';
      `);

      // The same delegation (session) redelivered.
      const result = await assignLinear({ session: "sess-1", title: "Fix auth v2" });

      expect(result.result).toBe("duplicate");

      const [task] = await db.select().from(schema.tasks);
      // A duplicate changes nothing, not even the title.
      expect(task?.title).toBe("Fix auth");
      // retryCount survives the duplicate redelivery.
      expect((task?.metadata as { retryCount?: number })?.retryCount).toBe(2);

      // Still exactly one inbox row, and the existing reply_targets carrying
      // "sess-1" are preserved (assign compares them for duplicate detection).
      const rows = await db.execute<{
        id: string;
        reply_targets: Array<{ id: string }>;
      }>(sql`SELECT id, reply_targets FROM inbox`);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.reply_targets[0]?.id).toBe("sess-1");
    });

    it("a duplicate created (same session) changes nothing: not the title, URL or flags, nor the run", async () => {
      // It used to refresh title, URL and flags.
      const { id: taskId } = await assignLinear({ session: "sess-1", flags: ["OLD"] });
      await db.execute(sql`
        UPDATE tasks
           SET owner_id = 'pod-a', heartbeat_at = now(), sandbox_id = 'sb-1', pvc_name = 'pvc-1',
               last_observed_event_seq = 7,
               pr_urls = '[{"repo":"r","url":"https://github.com/o/r/pull/1","branch":"b","commit_sha":"c"}]'::jsonb
         WHERE id = ${taskId};
      `);
      await db.execute(sql`UPDATE inbox SET status = 'delivered'`);
      const [before] = await db.execute<{ id: string }>(sql`SELECT id FROM inbox`);

      const result = await assignLinear({
        session: "sess-1",
        title: "Fix auth (edited)",
        url: "https://linear.app/x/issue/ISS-1/fix-auth-edited",
        flags: ["NEW"],
      });

      expect(result).toEqual({
        id: taskId,
        key: "ISS-1",
        result: "duplicate",
        prevSandboxId: null,
      });
      const task = await repo.getById(taskId);
      expect({ title: task?.title, url: task?.externalUrl, metadata: task?.metadata }).toEqual({
        title: "Fix auth",
        url: "https://linear.app/x/issue/ISS-1",
        metadata: { experimentalFlags: ["OLD"] },
      });
      expect({
        ownerId: task?.ownerId,
        sandboxId: task?.sandboxId,
        pvcName: task?.pvcName,
        seq: Number(task?.lastObservedEventSeq),
        prs: task?.prUrls,
      }).toEqual({
        ownerId: "pod-a",
        sandboxId: "sb-1",
        pvcName: "pvc-1",
        seq: 7,
        prs: [{ repo: "r", url: "https://github.com/o/r/pull/1", branch: "b", commit_sha: "c" }],
      });
      const rows = await db.execute<{ id: string; status: string; payload: { title: string } }>(
        sql`SELECT id, status, payload FROM inbox`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: (before as { id: string }).id,
        status: "delivered",
        payload: { title: "Fix auth" },
      });
    });
  });

  describe("a preview after a re-assignment", () => {
    // A re-assignment keeps the old rows and starts on a new volume. What the
    // preview link reads about failed rounds and the last wake must be about
    // the new run only, or a task that was assigned again could never be
    // woken.
    const inbox = new InboxRepository();
    const reassign = (taskId: string) =>
      repo.restartTaskWithInbox({
        taskId,
        inboxPayload: { ...assignmentContent, title: "Fix auth v2" },
        inboxReplyTargets: [linearTarget("sess-2")],
        flags: [],
      });
    const round = async (taskId: string, kind: string, status: string, reason?: string) => {
      await db.execute(sql`
        INSERT INTO inbox (task_id, source, kind, external_id, payload, status, failure_reason)
             VALUES (${taskId}, 'github', ${kind}, ${crypto.randomUUID()}, '{}'::jsonb,
                     ${status}, ${reason ?? null})`);
    };

    it("a round that failed before it does not count after it", async () => {
      const { id } = await assignLinear();
      await round(id, "comment", "failed", "sandbox crashed");
      // Open at the re-assignment, which marks it failed as superseded.
      await round(id, "review", "pending");
      expect(await inbox.hasFailedRound(id)).toBe(true);

      await reassign(id);
      const rows = await db.execute<{ kind: string; status: string }>(
        sql`SELECT kind, status FROM inbox WHERE task_id = ${id} ORDER BY kind`,
      );
      expect([...rows]).toEqual([
        { kind: "assignment", status: "pending" },
        { kind: "comment", status: "failed" },
        { kind: "review", status: "failed" },
      ]);
      expect(await inbox.hasFailedRound(id)).toBe(false);

      // A round of the new run that fails counts again, and so does its
      // assignment.
      await round(id, "ci_result", "failed", "boom");
      expect(await inbox.hasFailedRound(id)).toBe(true);
      await db.execute(sql`DELETE FROM inbox WHERE task_id = ${id} AND kind = 'ci_result'`);
      await db.execute(
        sql`UPDATE inbox SET status = 'failed' WHERE task_id = ${id} AND kind = 'assignment'`,
      );
      expect(await inbox.hasFailedRound(id)).toBe(true);
    });

    it("a wake that found no volume before it is not the last wake after it", async () => {
      const { id } = await assignLinear();
      await round(id, "preview_wake", "failed", "workspace_missing");
      expect(await inbox.lastPreviewWake(id)).toMatchObject({
        status: "failed",
        failureReason: "workspace_missing",
      });

      await reassign(id);
      expect(await inbox.lastPreviewWake(id)).toBeNull();

      // A wake of the new run is found again.
      const row = await inbox.appendPreviewWakeIfAbsent({
        taskId: id,
        externalId: `preview-wake:${id}:1`,
        payload: {
          task_id: id,
          task_key: "ISS-1",
          requested_at: "2026-12-09T00:00:00.000Z",
          mode: "resume",
        },
      });
      expect(row).not.toBeNull();
      expect(await inbox.lastPreviewWake(id)).toMatchObject({ status: "pending" });
    });
  });

  describe("restartTaskWithInbox", () => {
    it("re-delegation: assign restarts, refreshing title, URL and flags and dropping retryCount", async () => {
      const { id: taskId } = await assignLinear({ session: "sess-1", flags: ["OLD"] });
      await db.execute(sql`
        UPDATE tasks SET metadata = metadata || '{"retryCount":2}'::jsonb WHERE id = ${taskId};
      `);

      await assignLinear({
        session: "sess-2",
        title: "Fix auth v2",
        url: "https://linear.app/x/issue/ISS-1/v2",
        flags: ["NEW"],
      });

      const task = await repo.getById(taskId);
      expect({ title: task?.title, url: task?.externalUrl, metadata: task?.metadata }).toEqual({
        title: "Fix auth v2",
        url: "https://linear.app/x/issue/ISS-1/v2",
        metadata: { experimentalFlags: ["NEW"] },
      });
      // A re-delegation logs task_restarted like any restart, on the new run.
      const [assignment] = await db.execute<{ id: string }>(
        sql`SELECT id FROM inbox WHERE kind = 'assignment'`,
      );
      const events = await db.execute(
        sql`SELECT type, inbox_id, data FROM task_events ORDER BY id`,
      );
      expect([...events].map((e) => e.type)).toEqual(["task_created", "task_restarted"]);
      expect(events[1]).toEqual({
        type: "task_restarted",
        inbox_id: assignment?.id,
        data: {
          title: "Fix auth v2",
          description: "desc",
          experimental_flags: ["NEW"],
          superseded_round_ids: [],
        },
      });
    });

    it("rolls back a re-delegation when its task_restarted insert fails", async () => {
      const { id: taskId } = await assignLinear({ session: "sess-1" });
      await db.execute(sql`UPDATE tasks SET sandbox_id = 'sb-old' WHERE id = ${taskId}`);
      await db.execute(
        sql`ALTER TABLE task_events ADD CONSTRAINT test_block CHECK (type <> 'task_restarted')`,
      );
      try {
        await expect(assignLinear({ session: "sess-2", title: "Fix auth v2" })).rejects.toThrow();
      } finally {
        await db.execute(sql`ALTER TABLE task_events DROP CONSTRAINT test_block`);
      }
      const task = await repo.getById(taskId);
      expect({ title: task?.title, sandboxId: task?.sandboxId }).toEqual({
        title: "Fix auth",
        sandboxId: "sb-old",
      });
      const [assignment] = await db.execute<{ reply_targets: unknown }>(
        sql`SELECT reply_targets FROM inbox WHERE kind = 'assignment'`,
      );
      expect(assignment?.reply_targets).toEqual([linearTarget("sess-1")]);
      const events = await db.execute(sql`SELECT type FROM task_events`);
      expect([...events]).toEqual([{ type: "task_created" }]);
    });

    it("stamps task_id/task_key on the assignment payload from the task row", async () => {
      const { id: taskId } = await assignLinear();
      const created = await db.execute<{ payload: unknown }>(
        sql`SELECT payload FROM inbox WHERE task_id = ${taskId}`,
      );
      expect(created[0]?.payload).toEqual({
        ...assignmentContent,
        task_id: taskId,
        task_key: "ISS-1",
      });

      await repo.restartTaskWithInbox({
        taskId,
        inboxPayload: { ...assignmentContent, title: "Fix auth v2" },
        inboxReplyTargets: [linearTarget("sess-2")],
        flags: [],
      });
      const restarted = await db.execute<{ payload: unknown }>(
        sql`SELECT payload FROM inbox WHERE task_id = ${taskId}`,
      );
      expect(restarted[0]?.payload).toEqual({
        ...assignmentContent,
        title: "Fix auth v2",
        task_id: taskId,
        task_key: "ISS-1",
      });
    });

    it("rotates and re-pends the task's single assignment inbox row, dead-letters open siblings, and resets the task", async () => {
      // Seed a task + assignment inbox row, then stage an in-flight run.
      const { id: taskId } = await assignLinear({ session: "sess-1" });
      await db.execute(sql`
        UPDATE tasks
           SET owner_id = 'pod-a', heartbeat_at = now(), sandbox_id = 'sb-old',
               pvc_name = 'pvc-old', last_observed_event_seq = 42,
               metadata = '{"retryCount":3}'::jsonb,
               pr_urls = '[{"repo":"api","url":"https://github.com/o/r/pull/1","branch":"devbox/old","commit_sha":"abc"}]'::jsonb
         WHERE id = ${taskId};
      `);
      await db.execute(sql`UPDATE inbox SET status = 'delivered' WHERE task_id = ${taskId};`);
      const [beforeAssignment] = await db.execute<{ id: string }>(
        sql`SELECT id FROM inbox WHERE task_id = ${taskId} AND kind = 'assignment';`,
      );
      if (!beforeAssignment) throw new Error("missing seeded assignment row");
      await db.execute(sql`
        INSERT INTO inbox (task_id, source, kind, external_id, payload, reply_targets, status)
             VALUES (${taskId}, 'linear', 'comment', 'activity-1',
                     ${JSON.stringify({ body: "old comment" })}::text::jsonb,
                     ${JSON.stringify([linearTarget("sess-1")])}::text::jsonb,
                     'pending'),
                    (${taskId}, 'github', 'review', 'review-1',
                     ${JSON.stringify({ body: "old review" })}::text::jsonb,
                     ${JSON.stringify([{ id: "review-1", spec: { kind: "github_review" } }])}::text::jsonb,
                     'delivered');
      `);

      const result = await repo.restartTaskWithInbox({
        taskId,
        inboxPayload: assignmentContent,
        inboxReplyTargets: [linearTarget("sess-2")],
        flags: [],
      });

      // The preempted sandbox is returned for the caller to kill.
      expect(result).toEqual({
        prevSandboxId: "sb-old",
        assignmentId: expect.any(String),
        supersededRoundIds: expect.any(Array),
      });

      // Task reset to a clean pending run; lease + sandbox + pvc + cursor cleared.
      const [task] = await db.select().from(schema.tasks);
      expect(task?.id).toBe(taskId);
      expect(task?.sandboxId).toBeNull();
      expect(task?.ownerId).toBeNull();
      expect(task?.heartbeatAt).toBeNull();
      expect(task?.pvcName).toBeNull();
      expect(Number(task?.lastObservedEventSeq)).toBe(0);
      expect(task?.prUrls).toEqual([]);
      // Re-delegation is a fresh attempt → the durable retry budget is dropped.
      expect((task?.metadata as { retryCount?: number })?.retryCount).toBeUndefined();

      // Still exactly one `assignment` inbox row for the Linear issue. The row
      // id rotates because it is the daemon-visible run identity, while
      // external_id stays the Linear issue id for idempotency.
      const assignments = await db.execute<{
        id: string;
        status: string;
        kind: string;
        external_id: string;
        reply_targets: unknown;
      }>(
        sql`SELECT id, status, kind, external_id, reply_targets FROM inbox WHERE kind = 'assignment';`,
      );
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.id).not.toBe(beforeAssignment.id);
      expect(assignments[0]?.status).toBe("pending");
      expect(assignments[0]?.kind).toBe("assignment");
      expect(assignments[0]?.external_id).toBe("issue-1");
      const rt = assignments[0]?.reply_targets as Array<{ id: string; spec: { kind: string } }>;
      expect(rt[0]?.id).toBe("sess-2");
      expect(rt[0]?.spec.kind).toBe("linear_session");

      const superseded = await db.execute<{
        kind: string;
        status: string;
        failure_reason: string | null;
      }>(
        sql`SELECT kind, status, failure_reason FROM inbox WHERE kind <> 'assignment' ORDER BY kind;`,
      );
      expect(superseded).toEqual([
        {
          kind: "comment",
          status: "failed",
          failure_reason: "superseded by re-delegation",
        },
        {
          kind: "review",
          status: "failed",
          failure_reason: "superseded by re-delegation",
        },
      ]);
    });
  });

  describe("requeueForRetry", () => {
    it("owner-guarded RESUME: keeps pvc/cursor/pr_urls + inbox rows, only drops sandbox_id + releases the lease", async () => {
      const { id: taskId } = await assignLinear();
      const prUrls = [
        {
          repo: "api",
          url: "https://github.com/o/r/pull/1",
          branch: "devbox/old",
          commit_sha: "abc",
        },
      ];
      await db.execute(sql`
        UPDATE tasks
           SET owner_id = 'pod-a', heartbeat_at = now(), sandbox_id = 'sb-old',
               pvc_name = 'pvc-old', last_observed_event_seq = 42,
               pr_urls = ${JSON.stringify(prUrls)}::text::jsonb
         WHERE id = ${taskId};
      `);
      await db.execute(sql`UPDATE inbox SET status = 'delivered' WHERE task_id = ${taskId};`);
      const [beforeAssignment] = await db.execute<{ id: string }>(
        sql`SELECT id FROM inbox WHERE task_id = ${taskId} AND kind = 'assignment';`,
      );
      if (!beforeAssignment) throw new Error("missing seeded assignment row");
      // A 'responded' sibling must stay terminal (only in-flight rows resume).
      await db.execute(sql`
        INSERT INTO inbox (task_id, source, kind, external_id, payload, reply_targets, status)
             VALUES (${taskId}, 'linear', 'comment', 'activity-1',
                     ${JSON.stringify({ body: "done comment" })}::text::jsonb,
                     ${JSON.stringify([linearTarget("sess-1")])}::text::jsonb,
                     'responded');
      `);

      // Wrong owner → no-op + false (lease lost / sibling took over). The retry
      // count bump is part of the same guarded UPDATE, so it must NOT land either.
      const wrong = await repo.requeueForRetry({ taskId, ownerId: "pod-b", retryCount: 1 });
      expect(wrong).toBe(false);
      const [stillOwned] = await db.select().from(schema.tasks);
      expect(stillOwned?.ownerId).toBe("pod-a");
      expect(stillOwned?.sandboxId).toBe("sb-old");
      expect((stillOwned?.metadata as { retryCount?: number })?.retryCount).toBeUndefined();

      // Correct owner → sandbox_id dropped + lease released + count stamped, true returned.
      const result = await repo.requeueForRetry({ taskId, ownerId: "pod-a", retryCount: 2 });
      expect(result).toBe(true);

      const [task] = await db.select().from(schema.tasks);
      expect(task?.sandboxId).toBeNull();
      // RESUME: the PVC, cursor and PRs are PRESERVED — the new sandbox picks up
      // the same workspace where the dead one left off.
      expect(task?.pvcName).toBe("pvc-old");
      expect(Number(task?.lastObservedEventSeq)).toBe(42);
      expect(task?.prUrls).toEqual(prUrls);
      // Durable retry counter persisted in metadata.
      expect((task?.metadata as { retryCount?: number })?.retryCount).toBe(2);
      // Lease RELEASED — the task re-enters the claim pool (any pod re-provisions
      // it within the concurrency cap); the durable count makes that safe.
      expect(task?.ownerId).toBeNull();
      expect(task?.heartbeatAt).toBeNull();

      // Inbox rows are UNTOUCHED: the in-flight assignment keeps its id + status
      // (claimNext re-claims on a 'delivered' row, runTask recreates the sandbox).
      const assignments = await db.execute<{
        id: string;
        status: string;
        external_id: string;
        payload: unknown;
      }>(sql`SELECT id, status, external_id, payload FROM inbox WHERE kind = 'assignment';`);
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.id).toBe(beforeAssignment.id);
      expect(assignments[0]?.status).toBe("delivered");
      expect(assignments[0]?.external_id).toBe("issue-1");
      expect(assignments[0]?.payload).toEqual({
        ...assignmentContent,
        task_id: taskId,
        task_key: "ISS-1",
      });

      // Sibling untouched too.
      const [sibling] = await db.execute<{ status: string }>(
        sql`SELECT status FROM inbox WHERE kind = 'comment';`,
      );
      expect(sibling?.status).toBe("responded");
    });
  });

  describe("claimNext", () => {
    it("returns null when no task has a pending inbox row", async () => {
      await insertTask({ externalId: "no-inbox" });
      expect(
        await repo.claimNext({
          ownerId: "pod-a",
          leaseTimeoutMs: 10_000,
          maxConcurrentSandboxes: 100,
          sources: ALL_SOURCES,
        }),
      ).toBeNull();
    });

    it("claims an unowned task that has a pending inbox row", async () => {
      const t = await insertTask({ externalId: "fresh" });
      await insertInboxRow(t.id);

      const task = await repo.claimNext({
        ownerId: "pod-a",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 100,
        sources: ALL_SOURCES,
      });

      expect(task?.id).toBe(t.id);
      expect(task?.ownerId).toBe("pod-a");
      expect(task?.heartbeatAt).toBeInstanceOf(Date);
    });

    it("skips a fresh-leased task even with a pending inbox row", async () => {
      const t = await insertTask({ ownerId: "pod-other", heartbeatAt: new Date() });
      await insertInboxRow(t.id);

      expect(
        await repo.claimNext({
          ownerId: "pod-a",
          leaseTimeoutMs: 10_000,
          maxConcurrentSandboxes: 100,
          sources: ALL_SOURCES,
        }),
      ).toBeNull();
    });

    it("adopts a stale-leased task with a pending inbox row", async () => {
      const t = await insertTask({ ownerId: "pod-dead" });
      await insertInboxRow(t.id);
      await db
        .update(schema.tasks)
        .set({ heartbeatAt: sql`now() - interval '1 hour'` })
        .where(sql`id = ${t.id}`);

      const task = await repo.claimNext({
        ownerId: "pod-live",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 100,
        sources: ALL_SOURCES,
      });
      expect(task?.id).toBe(t.id);
      expect(task?.ownerId).toBe("pod-live");
    });

    it("adopts a stale-leased task whose only inbox row is 'delivered' (pod-restart recovery)", async () => {
      // Pod-restart scenario: old owner backdated its heartbeat in stop(), but
      // the in-flight task's inbox row already advanced to 'delivered' before
      // the restart. The sandbox is still alive — the new pod must adopt and
      // resume cursor consumption.
      const t = await insertTask({ ownerId: "pod-dead", sandboxId: "sbx-inflight" });
      const inb = await insertInboxRow(t.id);
      await db.execute(sql`UPDATE inbox SET status = 'delivered' WHERE id = ${inb.id}`);
      await db
        .update(schema.tasks)
        .set({ heartbeatAt: sql`now() - interval '1 hour'` })
        .where(sql`id = ${t.id}`);

      const task = await repo.claimNext({
        ownerId: "pod-live",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 100,
        sources: ALL_SOURCES,
      });
      expect(task?.id).toBe(t.id);
      expect(task?.ownerId).toBe("pod-live");
    });

    it("skips a delivered-only task whose lease is fresh (in-flight, healthy owner)", async () => {
      const t = await insertTask({
        ownerId: "pod-other",
        heartbeatAt: new Date(),
        sandboxId: "sbx-1",
      });
      const inb = await insertInboxRow(t.id);
      await db.execute(sql`UPDATE inbox SET status = 'delivered' WHERE id = ${inb.id}`);

      expect(
        await repo.claimNext({
          ownerId: "pod-a",
          leaseTimeoutMs: 10_000,
          maxConcurrentSandboxes: 100,
          sources: ALL_SOURCES,
        }),
      ).toBeNull();
    });

    it("orders by the oldest pending inbox row first (FIFO)", async () => {
      const a = await insertTask({ externalId: "a" });
      const b = await insertTask({ externalId: "b" });
      await insertInboxRow(a.id);
      await insertInboxRow(b.id);
      // Make b's pending inbox row the older one — it should be claimed first.
      await db.execute(
        sql`UPDATE inbox SET created_at = now() - interval '1 hour' WHERE task_id = ${b.id}`,
      );

      const task = await repo.claimNext({
        ownerId: "pod-a",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 100,
        sources: ALL_SOURCES,
      });
      expect(task?.id).toBe(b.id);
    });

    it("concurrency cap gates a fresh provision (sandbox_id NULL)", async () => {
      // One task already holds a sandbox slot.
      await insertTask({ externalId: "running", sandboxId: "sbx-1" });
      const fresh = await insertTask({ externalId: "fresh" });
      await insertInboxRow(fresh.id);

      expect(
        await repo.claimNext({
          ownerId: "pod-a",
          leaseTimeoutMs: 10_000,
          maxConcurrentSandboxes: 1,
          sources: ALL_SOURCES,
        }),
      ).toBeNull();
    });

    it("a task that already holds a sandbox is claimable even at the cap", async () => {
      const t = await insertTask({ externalId: "has-sbx", sandboxId: "sbx-1" });
      await insertInboxRow(t.id);

      const task = await repo.claimNext({
        ownerId: "pod-a",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 1,
        sources: ALL_SOURCES,
      });
      expect(task?.id).toBe(t.id);
    });

    it("a claimed-but-unprovisioned task counts toward the cap", async () => {
      // A task mid-provision: claimed (owner set, fresh heartbeat), pending
      // inbox row, but sandbox_id still NULL because attachSandboxResources
      // hasn't run yet. It is consuming a sandbox slot — claimNext must NOT
      // claim a second fresh task while it occupies the only slot.
      const provisioning = await insertTask({
        externalId: "provisioning",
        ownerId: "pod-busy",
        heartbeatAt: new Date(),
      });
      await insertInboxRow(provisioning.id);

      const fresh = await insertTask({ externalId: "fresh" });
      await insertInboxRow(fresh.id);

      // Cap of 1, the in-flight provision occupies it → no fresh claim.
      expect(
        await repo.claimNext({
          ownerId: "pod-a",
          leaseTimeoutMs: 10_000,
          maxConcurrentSandboxes: 1,
          sources: ALL_SOURCES,
        }),
      ).toBeNull();
    });

    it("a claimed-but-unprovisioned task with a DELIVERED row counts toward the cap (retry recreate window)", async () => {
      // The sandbox-failure RETRY path: requeueForRetry released the task (now
      // re-claimed: owner set, fresh heartbeat) with sandbox_id NULL and its
      // in-flight assignment row still 'delivered' (never re-pended). During its
      // recreate-from-PVC window it IS about to consume a slot, so it must count —
      // otherwise a retry wave over-admits past the cap.
      const recreating = await insertTask({
        externalId: "recreating",
        ownerId: "pod-busy",
        heartbeatAt: new Date(),
      });
      await insertInboxRow(recreating.id, { status: "delivered" });

      const fresh = await insertTask({ externalId: "fresh" });
      await insertInboxRow(fresh.id);

      // Cap of 1, the in-flight recreate occupies it → no fresh claim.
      expect(
        await repo.claimNext({
          ownerId: "pod-a",
          leaseTimeoutMs: 10_000,
          maxConcurrentSandboxes: 1,
          sources: ALL_SOURCES,
        }),
      ).toBeNull();
    });

    it("a stale-leased mid-provision task does NOT count toward the cap", async () => {
      // Same shape as above but the heartbeat is stale — the prior owner is
      // dead, that slot is not really in use, so a fresh provision may proceed.
      const stale = await insertTask({ externalId: "stale-provision", ownerId: "pod-dead" });
      await insertInboxRow(stale.id);
      await db
        .update(schema.tasks)
        .set({ heartbeatAt: sql`now() - interval '1 hour'` })
        .where(sql`id = ${stale.id}`);

      const fresh = await insertTask({ externalId: "fresh" });
      await insertInboxRow(fresh.id);
      // Make the stale task's pending row the oldest so it sorts first if
      // eligible; we then assert a claim still happens at cap 1.
      await db.execute(
        sql`UPDATE inbox SET created_at = now() - interval '2 hours' WHERE task_id = ${stale.id}`,
      );

      const task = await repo.claimNext({
        ownerId: "pod-a",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 1,
        sources: ALL_SOURCES,
      });
      // A claim succeeds — the stale lease did not consume the only slot.
      expect(task?.id).toBe(stale.id);
    });

    it("a task holding a sandbox AND a pending row is not double-counted", async () => {
      // The task both holds a sandbox and has a pending inbox row. It must
      // count as exactly ONE slot, not two — so with cap 2 a second fresh
      // provision is still allowed.
      const inflight = await insertTask({
        externalId: "inflight",
        ownerId: "pod-busy",
        heartbeatAt: new Date(),
        sandboxId: "sbx-inflight",
      });
      await insertInboxRow(inflight.id);

      const fresh = await insertTask({ externalId: "fresh" });
      await insertInboxRow(fresh.id);

      const task = await repo.claimNext({
        ownerId: "pod-a",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 2,
        sources: ALL_SOURCES,
      });
      // running.n == 1 (not 2) → the fresh task is claimable.
      expect(task?.id).toBe(fresh.id);
    });
  });

  describe("releaseLease", () => {
    it("owner-guarded; clears owner_id + heartbeat_at", async () => {
      const t = await insertTask({ ownerId: "pod-a", heartbeatAt: new Date(), sandboxId: "sbx-1" });

      const wrong = await repo.releaseLease({ taskId: t.id, ownerId: "pod-other" });
      expect(wrong).toEqual([]);

      const right = await repo.releaseLease({ taskId: t.id, ownerId: "pod-a" });
      expect(right).toEqual([{ id: t.id }]);

      const [row] = await db.select().from(schema.tasks);
      expect(row?.ownerId).toBeNull();
      expect(row?.heartbeatAt).toBeNull();
      expect(row?.sandboxId).toBe("sbx-1"); // not cleared without flag
    });

    it("alsoClearSandbox=true nulls sandbox_id too", async () => {
      const t = await insertTask({ ownerId: "pod-a", heartbeatAt: new Date(), sandboxId: "sbx-1" });
      await repo.releaseLease({ taskId: t.id, ownerId: "pod-a", alsoClearSandbox: true });
      const [row] = await db.select().from(schema.tasks);
      expect(row?.sandboxId).toBeNull();
    });
  });

  describe("recordEventCursor", () => {
    const ev = (seq: number, inboxId: string | null = null): HarnessEvent =>
      ({
        seq,
        ts: "2026-10-07T12:00:00Z",
        type: "agent_action",
        inbox_id: inboxId ?? "0192f000-0000-7000-8000-0000000000aa",
        target_id: "t",
        body: `step ${seq}`,
      }) as HarnessEvent;

    const events = () =>
      db.execute<Record<string, unknown>>(
        sql`SELECT task_id, origin, type, inbox_id, seq::int AS seq, data FROM task_events ORDER BY id`,
      );

    it("advances the cursor; owner-guarded + monotonic-guarded (Linear: logs the event)", async () => {
      const t = await insertTask({ ownerId: "pod-a", lastObservedEventSeq: 2 });
      expect(
        await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-x", event: ev(5) }),
      ).toEqual([]);
      expect(
        await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(5) }),
      ).toEqual([{ id: t.id }]);
      expect(
        await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(3) }),
      ).toEqual([]);
      const [row] = await db.select().from(schema.tasks);
      expect(row?.lastObservedEventSeq).toBe(5);
      // Only the advance is logged: not the call without the lease, nor the replay.
      expect(await events()).toEqual([
        {
          task_id: t.id,
          origin: "daemon",
          type: "agent_action",
          inbox_id: "0192f000-0000-7000-8000-0000000000aa",
          seq: 5,
          data: ev(5),
        },
      ]);
    });

    it("renews the lease with each advance", async () => {
      const stale = new Date(Date.now() - 100_000);
      const t = await insertTask({ ownerId: "pod-a", heartbeatAt: stale });
      await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(1) });
      const [row] = await db.select().from(schema.tasks);
      expect(row?.heartbeatAt?.getTime()).toBeGreaterThan(stale.getTime() + 90_000);
    });

    it("a Linear task logs the events of its GitHub round", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      const [round] = await db.execute<{ id: string }>(sql`
        INSERT INTO inbox (task_id, source, kind, external_id, payload)
             VALUES (${t.id}, 'github', 'comment', '555', '{}'::jsonb)
        RETURNING id`);
      const roundId = (round as { id: string }).id;
      await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(1, roundId) });
      expect(await events()).toEqual([
        {
          task_id: t.id,
          origin: "daemon",
          type: "agent_action",
          inbox_id: roundId,
          seq: 1,
          data: ev(1, roundId),
        },
      ]);
    });

    // Postgres rejects both in jsonb; a rejected insert would fail the cursor
    // advance on every tick, after the message was already sent.
    it("a Linear task's event with a NUL and a lone surrogate advances the cursor, cleaned", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      const line = JSON.stringify({
        seq: 1,
        ts: "2026-10-07T12:00:00Z",
        type: "agent_response",
        inbox_id: "0192f000-0000-7000-8000-0000000000aa",
        target_id: "t",
        body: "do\u0000ne\ud800",
      });
      const event = validateHarnessEvent(JSON.parse(line));
      if (!event) throw new Error("the event was dropped");
      expect(await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event })).toEqual([
        { id: t.id },
      ]);
      expect((await repo.getById(t.id))?.lastObservedEventSeq).toBe(1);
      expect(await events()).toEqual([
        {
          task_id: t.id,
          origin: "daemon",
          type: "agent_response",
          inbox_id: "0192f000-0000-7000-8000-0000000000aa",
          seq: 1,
          data: {
            seq: 1,
            ts: "2026-10-07T12:00:00Z",
            type: "agent_response",
            inbox_id: "0192f000-0000-7000-8000-0000000000aa",
            target_id: "t",
            body: "done\ufffd",
          },
        },
      ]);
    });

    it("API task: one log row per event, holding the full event", async () => {
      const t = await insertTask({ source: "api", ownerId: "pod-a" });
      await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(1) });
      await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(1) }); // replay: cursor already past
      expect(await events()).toEqual([
        {
          task_id: t.id,
          origin: "daemon",
          type: "agent_action",
          inbox_id: "0192f000-0000-7000-8000-0000000000aa",
          seq: 1,
          data: ev(1),
        },
      ]);
    });

    it("a crash before commit leaves no cursor advance and no row; the replay writes once", async () => {
      const t = await insertTask({ source: "api", ownerId: "pod-a" });
      // A non-uuid inbox_id makes the log INSERT fail inside the transaction:
      // the stand-in for a crash between the cursor update and the commit.
      await expect(
        repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(1, "not-a-uuid") }),
      ).rejects.toThrow();
      expect((await repo.getById(t.id))?.lastObservedEventSeq).toBe(0);
      expect(await events()).toEqual([]);

      await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(1) });
      expect((await repo.getById(t.id))?.lastObservedEventSeq).toBe(1);
      expect(await events()).toEqual([
        {
          task_id: t.id,
          origin: "daemon",
          type: "agent_action",
          inbox_id: "0192f000-0000-7000-8000-0000000000aa",
          seq: 1,
          data: ev(1),
        },
      ]);
    });

    it("a pod without the lease writes nothing", async () => {
      const t = await insertTask({ source: "api", ownerId: "pod-b" });
      expect(
        await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(1) }),
      ).toEqual([]);
      expect(await events()).toEqual([]);
    });

    it("after a restart the old owner writes nothing and the new run's seq 1 is logged", async () => {
      const t = await insertTask({ source: "api", ownerId: "pod-a", lastObservedEventSeq: 5 });
      await insertInboxRow(t.id, { status: "delivered" });
      const { assignmentId } = await repo.restartTaskWithInbox({
        taskId: t.id,
        inboxPayload: { title: "t", description: null, external_url: "u", target_id: t.id },
        inboxReplyTargets: [{ id: t.id, spec: { kind: "api_session" } }],
        flags: [],
      });
      expect(
        await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event: ev(6) }),
      ).toEqual([]);
      await db.execute(sql`UPDATE tasks SET owner_id = 'pod-b' WHERE id = ${t.id}`);
      await repo.recordEventCursor({ taskId: t.id, ownerId: "pod-b", event: ev(1) });
      expect(await events()).toEqual([
        {
          task_id: t.id,
          origin: "control_plane",
          type: "task_restarted",
          inbox_id: assignmentId,
          seq: null,
          data: {
            title: "t",
            description: null,
            experimental_flags: [],
            superseded_round_ids: [],
          },
        },
        {
          task_id: t.id,
          origin: "daemon",
          type: "agent_action",
          inbox_id: "0192f000-0000-7000-8000-0000000000aa",
          seq: 1,
          data: ev(1),
        },
      ]);
    });
  });

  describe("TaskEventRepository.listAfter", () => {
    it("pages by id after the cursor, ascending", async () => {
      const t = await insertTask({ source: "api" });
      for (const type of ["a", "b", "c"]) {
        await insertCpEvent(db, {
          taskId: t.id,
          type: "round_failed",
          inboxId: null,
          data: { type },
        });
      }
      await db.execute(sql`UPDATE task_events SET created_at = '2026-10-07T12:00:00Z'`);
      const page = await new TaskEventRepository().listAfter(t.id, 1, 1);
      expect(page).toEqual([
        {
          id: 2,
          task_id: t.id,
          origin: "control_plane",
          type: "round_failed",
          inbox_id: null,
          seq: null,
          data: { type: "b" },
          created_at: new Date("2026-10-07T12:00:00Z"),
        },
      ]);
    });
  });

  describe("setPreviewReady", () => {
    const manifest = (port: number) => ({
      version: 1,
      services: [{ name: "web", port, protocol: "http", primary: true as const }],
    });
    const read = async (id: string) => {
      const [row] = await db.execute<{ preview_manifest: unknown; preview_ready_at: Date | null }>(
        sql`SELECT preview_manifest, preview_ready_at FROM tasks WHERE id = ${id}`,
      );
      return row as { preview_manifest: unknown; preview_ready_at: Date | null };
    };

    it("stores the manifest as an object and sets the ready time once", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      expect((await read(t.id)).preview_ready_at).toBeNull();

      expect(
        await repo.setPreviewReady({ taskId: t.id, ownerId: "pod-a", manifest: manifest(3000) }),
      ).toEqual([{ id: t.id, firstTime: true }]);
      const first = await read(t.id);
      // An object, not a JSON string inside jsonb.
      expect(first.preview_manifest).toEqual(manifest(3000));
      expect(first.preview_ready_at).not.toBeNull();

      // A later report replaces the manifest and keeps the first ready time.
      expect(
        await repo.setPreviewReady({ taskId: t.id, ownerId: "pod-a", manifest: manifest(3001) }),
      ).toEqual([{ id: t.id, firstTime: false }]);
      const second = await read(t.id);
      expect(second.preview_manifest).toEqual(manifest(3001));
      expect(second.preview_ready_at).toEqual(first.preview_ready_at);
    });

    it("owner-guarded: returns 0 rows on stale-lease takeover and writes nothing", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      expect(
        await repo.setPreviewReady({ taskId: t.id, ownerId: "pod-other", manifest: manifest(1) }),
      ).toEqual([]);
      expect(await read(t.id)).toEqual({ preview_manifest: null, preview_ready_at: null });
    });
  });

  describe("clearStaleSandboxForPreviewWake", () => {
    const read = async (id: string) => {
      const [row] = await db.execute(
        sql`SELECT sandbox_id, owner_id, heartbeat_at FROM tasks WHERE id = ${id}`,
      );
      return row;
    };
    const held = {
      ownerId: "pod-a",
      heartbeatAt: new Date(),
      sandboxId: "sbx-old",
      pvcName: "vol-1",
    };

    it("drops the sandbox and the lease, so a pending wake makes the task claimable", async () => {
      const t = await insertTask(held);
      await insertInboxRow(t.id);
      const claim = () =>
        repo.claimNext({
          ownerId: "pod-b",
          leaseTimeoutMs: 60_000,
          maxConcurrentSandboxes: 100,
          sources: ALL_SOURCES,
        });
      // Held by a live lease: not claimable.
      expect(await claim()).toBeNull();
      expect(
        await repo.clearStaleSandboxForPreviewWake({ taskId: t.id, sandboxId: "sbx-old" }),
      ).toEqual([{ id: t.id }]);
      expect(await read(t.id)).toEqual({ sandbox_id: null, owner_id: null, heartbeat_at: null });
      const claimed = await claim();
      expect(claimed).toMatchObject({ id: t.id, sandboxId: null, pvcName: "vol-1" });
    });

    it("changes nothing when the task has another sandbox by now, or no volume", async () => {
      const moved = await insertTask({ ...held, sandboxId: "sbx-new" });
      expect(
        await repo.clearStaleSandboxForPreviewWake({ taskId: moved.id, sandboxId: "sbx-old" }),
      ).toEqual([]);
      expect(await read(moved.id)).toMatchObject({ sandbox_id: "sbx-new", owner_id: "pod-a" });

      const noVolume = await insertTask({ ...held, pvcName: null });
      expect(
        await repo.clearStaleSandboxForPreviewWake({ taskId: noVolume.id, sandboxId: "sbx-old" }),
      ).toEqual([]);
      expect(await read(noVolume.id)).toMatchObject({ sandbox_id: "sbx-old", owner_id: "pod-a" });
    });
  });

  describe("appendPrUrl", () => {
    it("appends to pr_urls, dedupes on url, returns the row id", async () => {
      const t = await insertTask({ ownerId: "pod-a" });

      const first = await repo.appendPrUrl({
        taskId: t.id,
        ownerId: "pod-a",
        prUrl: "https://github.com/o/r/pull/1",
        repo: "r",
        branch: "b",
        commitSha: "abc",
      });
      expect(first).toEqual([{ id: t.id, firstTime: true }]);
      // Re-append same url — should not duplicate.
      await repo.appendPrUrl({
        taskId: t.id,
        ownerId: "pod-a",
        prUrl: "https://github.com/o/r/pull/1",
        repo: "r",
        branch: "b",
        commitSha: "abc",
      });
      await repo.appendPrUrl({
        taskId: t.id,
        ownerId: "pod-a",
        prUrl: "https://github.com/o/r/pull/2",
        repo: "r2",
        branch: "b2",
        commitSha: "def",
      });

      const [row] = await db.select().from(schema.tasks);
      const urls = (row?.prUrls as Array<{ url: string }> | undefined)?.map((e) => e.url);
      expect(urls).toEqual(["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"]);
    });

    it("re-appending a known url still returns the row, with firstTime false", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      const pr = {
        taskId: t.id,
        ownerId: "pod-a",
        prUrl: "https://github.com/o/r/pull/1",
        repo: "r",
        branch: "b",
        commitSha: "abc",
      };
      expect(await repo.appendPrUrl(pr)).toEqual([{ id: t.id, firstTime: true }]);
      expect(await repo.appendPrUrl(pr)).toEqual([{ id: t.id, firstTime: false }]);
    });

    it("owner-guarded: returns 0 rows on stale-lease takeover", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      const wrong = await repo.appendPrUrl({
        taskId: t.id,
        ownerId: "pod-other",
        prUrl: "https://github.com/o/r/pull/1",
        repo: "r",
        branch: "b",
        commitSha: "abc",
      });
      expect(wrong).toEqual([]);

      const [row] = await db.select().from(schema.tasks);
      expect(row?.prUrls).toEqual([]); // not written
    });
  });

  describe("setSandboxId / getById / findByExternalId / findByPrUrl", () => {
    it("setSandboxId owner-guarded", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      expect(await repo.setSandboxId({ taskId: t.id, ownerId: "pod-x", sandboxId: "s" })).toEqual(
        [],
      );
      expect(await repo.setSandboxId({ taskId: t.id, ownerId: "pod-a", sandboxId: "s" })).toEqual([
        { id: t.id },
      ]);
    });

    it("getById returns the row or null", async () => {
      const t = await insertTask();
      expect((await repo.getById(t.id))?.id).toBe(t.id);
      expect(await repo.getById(crypto.randomUUID())).toBeNull();
    });

    it("getByIdOwnedBy returns the row only for the owning pod", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      expect((await repo.getByIdOwnedBy(t.id, "pod-a"))?.id).toBe(t.id);
      // Takeover: a different owner sees null → reconcileOne self-evicts.
      expect(await repo.getByIdOwnedBy(t.id, "pod-other")).toBeNull();
    });

    it("findByExternalId matches on source + external_id", async () => {
      const t = await insertTask({ externalId: "linear-uuid-1" });
      expect((await repo.findByExternalId("linear", "linear-uuid-1"))?.id).toBe(t.id);
      expect(await repo.findByExternalId("linear", "nope")).toBeNull();
      expect(await repo.findByExternalId("api", "linear-uuid-1")).toBeNull();
    });

    it("findByPrUrl matches via the GIN-indexed jsonb predicate", async () => {
      const t = await insertTask({ ownerId: "pod-a" });
      await repo.appendPrUrl({
        taskId: t.id,
        ownerId: "pod-a",
        prUrl: "https://github.com/o/r/pull/9",
        repo: "r",
        branch: "b",
        commitSha: "sha",
      });
      expect((await repo.findByPrUrl("https://github.com/o/r/pull/9"))?.id).toBe(t.id);
      expect(await repo.findByPrUrl("https://github.com/o/r/pull/404")).toBeNull();
    });
  });

  describe("listInFlightOwnedBy", () => {
    it("listInFlightOwnedBy returns owned tasks with a sandbox attached", async () => {
      const withSbx = await insertTask({ externalId: "a", ownerId: "pod-a", sandboxId: "sbx-a" });
      await insertTask({ externalId: "b", ownerId: "pod-a" }); // no sandbox
      await insertTask({ externalId: "c", ownerId: "pod-b", sandboxId: "sbx-c" }); // other pod

      const ids = (await repo.listInFlightOwnedBy("pod-a", ALL_SOURCES)).map((r) => r.id);
      expect(ids).toEqual([withSbx.id]);
    });
  });

  describe("source filter (an image never works a source it doesn't know)", () => {
    it("claimNext and listInFlightOwnedBy skip a task whose source is not in the list", async () => {
      const api = await insertTask({ source: "api", externalId: "api-unclaimed" });
      await insertInboxRow(api.id);
      const apiOwned = await insertTask({
        source: "api",
        externalId: "api-owned",
        ownerId: "pod-a",
        sandboxId: "sbx-api",
      });
      const linear = await insertTask({
        externalId: "lin-owned",
        ownerId: "pod-a",
        sandboxId: "sbx-l",
      });
      const opts = {
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 100,
        sources: ["linear" as const],
      };

      expect(await repo.claimNext({ ownerId: "pod-b", ...opts })).toBeNull();
      expect((await repo.listInFlightOwnedBy("pod-a", ["linear"])).map((r) => r.id)).toEqual([
        linear.id,
      ]);
      // The same rows with the source listed: claimed and listed.
      expect((await repo.claimNext({ ownerId: "pod-b", ...opts, sources: ALL_SOURCES }))?.id).toBe(
        api.id,
      );
      expect(
        (await repo.listInFlightOwnedBy("pod-a", ALL_SOURCES)).map((r) => r.id).sort(),
      ).toEqual([apiOwned.id, linear.id].sort());
    });
  });

  describe("heartbeatOwnedBy / backdateHeartbeatsOwnedBy", () => {
    it("heartbeat updates only rows owned by us", async () => {
      const mine = await insertTask({
        externalId: "mine",
        ownerId: "pod-a",
        heartbeatAt: new Date("2020-01-01"),
      });
      const theirs = await insertTask({
        externalId: "theirs",
        ownerId: "pod-b",
        heartbeatAt: new Date("2020-01-01"),
      });

      // The renewed tasks: a task taken over is missing.
      expect(await repo.heartbeatOwnedBy("pod-a")).toEqual([{ id: mine.id }]);

      const rows = await db.select().from(schema.tasks);
      expect(rows.find((r) => r.id === mine.id)?.heartbeatAt?.getFullYear()).toBeGreaterThan(2020);
      expect(rows.find((r) => r.id === theirs.id)?.heartbeatAt?.getFullYear()).toBe(2020);
    });

    it("backdate makes own heartbeats immediately stale", async () => {
      const t = await insertTask({ ownerId: "pod-a", heartbeatAt: new Date() });
      await insertInboxRow(t.id);

      await repo.backdateHeartbeatsOwnedBy("pod-a");
      const task = await repo.claimNext({
        ownerId: "pod-b",
        leaseTimeoutMs: 10_000,
        maxConcurrentSandboxes: 100,
        sources: ALL_SOURCES,
      });
      expect(task?.id).toBe(t.id);
      expect(task?.ownerId).toBe("pod-b");
    });
  });

  describe("attachSandboxResources", () => {
    it("stamps sandbox_id + pvc_name, owner-guarded", async () => {
      const t = await insertTask({ ownerId: "pod-a" });

      expect(
        await repo.attachSandboxResources({
          taskId: t.id,
          ownerId: "pod-x",
          sandboxId: "sbx-1",
          pvcName: "pvc-1",
        }),
      ).toEqual([]);

      expect(
        await repo.attachSandboxResources({
          taskId: t.id,
          ownerId: "pod-a",
          sandboxId: "sbx-1",
          pvcName: "pvc-1",
        }),
      ).toEqual([{ id: t.id }]);

      const [row] = await db.select().from(schema.tasks);
      expect(row?.sandboxId).toBe("sbx-1");
      expect(row?.pvcName).toBe("pvc-1");
    });
  });

  describe("reapIdleTasks", () => {
    it("reaps a task whose inbox rows are all terminal and idle past idleMs", async () => {
      const idle = await insertTask({
        externalId: "idle",
        ownerId: "pod-a",
        heartbeatAt: new Date(),
        sandboxId: "sbx-idle",
      });
      // Terminal inbox row, updated_at backdated past the idle window.
      await insertInboxRow(idle.id, { status: "responded", updatedAtSecondsAgo: 60 });

      const reaped = await repo.reapIdleTasks({
        ownerId: "pod-a",
        leaseTimeoutMs: 60_000,
        idleMs: 1000,
      });
      expect(reaped).toEqual([{ id: idle.id, sandboxId: "sbx-idle" }]);

      const [row] = await db.select().from(schema.tasks);
      expect(row?.ownerId).toBeNull();
      expect(row?.sandboxId).toBeNull();
      expect(row?.heartbeatAt).toBeNull();
    });

    describe("a task that has reported a preview", () => {
      // Two idle tasks, both with a sandbox and a row that finished
      // `idleSeconds` ago; one has reported a preview.
      const pair = async (idleSeconds: number) => {
        const plain = await insertTask({ ownerId: "pod-a", sandboxId: "sbx-plain" });
        const preview = await insertTask({ ownerId: "pod-a", sandboxId: "sbx-preview" });
        await db.execute(sql`UPDATE tasks SET preview_ready_at = now() WHERE id = ${preview.id}`);
        for (const t of [plain, preview]) {
          await insertInboxRow(t.id, { status: "responded", updatedAtSecondsAgo: idleSeconds });
        }
        return { plain, preview };
      };
      const reap = async (previewIdleMs?: number) =>
        (
          await repo.reapIdleTasks({
            ownerId: "pod-a",
            leaseTimeoutMs: 60_000,
            idleMs: 10_000,
            previewIdleMs,
          })
        )
          .map((r) => r.sandboxId)
          .sort();

      it("keeps its sandbox past the normal idle time, up to its own", async () => {
        await pair(60);
        expect(await reap(120_000)).toEqual(["sbx-plain"]);
      });

      it("loses it once idle past its own time", async () => {
        await pair(180);
        expect(await reap(120_000)).toEqual(["sbx-plain", "sbx-preview"]);
      });

      it("is never removed sooner than another task, whatever its time says", async () => {
        // Idle for 5 seconds: under the normal 10, over a preview time of 1.
        await pair(5);
        expect(await reap(1_000)).toEqual([]);
      });

      it("has the normal idle time when no preview time is given", async () => {
        await pair(60);
        expect(await reap()).toEqual(["sbx-plain", "sbx-preview"]);
      });

      it("counts from its last finished row, so a wake starts the time again", async () => {
        const { preview } = await pair(180);
        await db.execute(sql`
          INSERT INTO inbox (task_id, source, kind, external_id, payload, status, updated_at)
               VALUES (${preview.id}, 'preview', 'preview_wake', 'preview-wake:x:1', '{}'::jsonb,
                       'responded', now() - interval '30 seconds')`);
        expect(await reap(120_000)).toEqual(["sbx-plain"]);
      });
    });

    it("does NOT reap a task with a pending inbox row, even when idle", async () => {
      const pinned = await insertTask({
        externalId: "pinned",
        ownerId: "pod-a",
        sandboxId: "sbx-pin",
      });
      // Pending row with an old updated_at — the pending status pins the
      // sandbox regardless of how stale the row is.
      await insertInboxRow(pinned.id, { updatedAtSecondsAgo: 60 });

      const reaped = await repo.reapIdleTasks({
        ownerId: "pod-a",
        leaseTimeoutMs: 60_000,
        idleMs: 1000,
      });
      expect(reaped).toEqual([]);
    });

    it("ignores a task whose inbox rows were updated within the idle window", async () => {
      const fresh = await insertTask({
        externalId: "fresh",
        ownerId: "pod-a",
        sandboxId: "sbx-fresh",
      });
      // Terminal but freshly updated — not idle yet.
      await insertInboxRow(fresh.id, { status: "responded" });

      const reaped = await repo.reapIdleTasks({
        ownerId: "pod-a",
        leaseTimeoutMs: 60_000,
        idleMs: 60_000,
      });
      expect(reaped).toEqual([]);
    });

    it("idle clock counts from the most recent inbox row's updated_at", async () => {
      // Two terminal rows — one old, one recent. max(updated_at) is the recent
      // one, so the task is NOT yet idle.
      const task = await insertTask({
        externalId: "two-rows",
        ownerId: "pod-a",
        sandboxId: "sbx-two",
      });
      await insertInboxRow(task.id, {
        externalId: "old",
        status: "responded",
        updatedAtSecondsAgo: 3600,
      });
      await insertInboxRow(task.id, {
        externalId: "recent",
        status: "responded",
        updatedAtSecondsAgo: 5,
      });

      const reaped = await repo.reapIdleTasks({
        ownerId: "pod-a",
        leaseTimeoutMs: 60_000,
        idleMs: 60_000,
      });
      expect(reaped).toEqual([]);
    });

    it("does NOT reap a live, fresh-heartbeat task owned by a different pod", async () => {
      // The reaper runs on every pod. A task pod-b owns and is heartbeating
      // must not be reaped by pod-a — without the owner filter it would be
      // (idle, all inbox rows terminal).
      const peer = await insertTask({
        externalId: "peer-owned",
        ownerId: "pod-b",
        heartbeatAt: new Date(),
        sandboxId: "sbx-peer",
      });
      await insertInboxRow(peer.id, { status: "responded", updatedAtSecondsAgo: 60 });

      const reaped = await repo.reapIdleTasks({
        ownerId: "pod-a",
        leaseTimeoutMs: 60_000,
        idleMs: 1000,
      });
      expect(reaped).toEqual([]);
    });

    it("DOES reap an idle task whose owner's lease has gone stale (orphaned)", async () => {
      // A different pod owned it but stopped heartbeating — orphaned, so any
      // pod's reaper may reclaim it.
      const orphan = await insertTask({
        externalId: "orphan",
        ownerId: "pod-b",
        heartbeatAt: new Date(Date.now() - 10 * 60_000),
        sandboxId: "sbx-orphan",
      });
      await insertInboxRow(orphan.id, { status: "responded", updatedAtSecondsAgo: 60 });

      const reaped = await repo.reapIdleTasks({
        ownerId: "pod-a",
        leaseTimeoutMs: 60_000,
        idleMs: 1000,
      });
      expect(reaped).toEqual([{ id: orphan.id, sandboxId: "sbx-orphan" }]);
    });
  });

  describe("sandbox_started events", () => {
    const events = () =>
      db.execute<Record<string, unknown>>(
        sql`SELECT type, inbox_id, data FROM task_events ORDER BY id`,
      );

    it("attachSandboxResources logs mode fresh for an API task", async () => {
      const t = await insertTask({ source: "api", ownerId: "pod-a" });
      await repo.attachSandboxResources({
        taskId: t.id,
        ownerId: "pod-a",
        sandboxId: "sbx",
        pvcName: "pvc",
      });
      expect([...(await events())]).toEqual([
        { type: "sandbox_started", inbox_id: null, data: { mode: "fresh" } },
      ]);
    });

    it("setSandboxId logs mode resume for an API task, and nothing when clearing", async () => {
      const t = await insertTask({ source: "api", ownerId: "pod-a" });
      await repo.setSandboxId({ taskId: t.id, ownerId: "pod-a", sandboxId: "sbx-2" });
      await repo.setSandboxId({ taskId: t.id, ownerId: "pod-a", sandboxId: null });
      expect([...(await events())]).toEqual([
        { type: "sandbox_started", inbox_id: null, data: { mode: "resume" } },
      ]);
    });

    it("a lost lease logs nothing; a Linear task logs like any other", async () => {
      const api = await insertTask({ source: "api", ownerId: "pod-b" });
      const lin = await insertTask({ ownerId: "pod-a" });
      await repo.attachSandboxResources({
        taskId: api.id,
        ownerId: "pod-a",
        sandboxId: "s",
        pvcName: "p",
      });
      await repo.attachSandboxResources({
        taskId: lin.id,
        ownerId: "pod-a",
        sandboxId: "s",
        pvcName: "p",
      });
      await repo.setSandboxId({ taskId: lin.id, ownerId: "pod-a", sandboxId: "s2" });
      const rows = await db.execute(
        sql`SELECT task_id, type, inbox_id, data FROM task_events ORDER BY id`,
      );
      expect([...rows]).toEqual([
        { task_id: lin.id, type: "sandbox_started", inbox_id: null, data: { mode: "fresh" } },
        { task_id: lin.id, type: "sandbox_started", inbox_id: null, data: { mode: "resume" } },
      ]);
    });

    it("rolls back the sandbox stamp when the event insert fails", async () => {
      const lin = await insertTask({ ownerId: "pod-a" });
      await db.execute(
        sql`ALTER TABLE task_events ADD CONSTRAINT test_block CHECK (type <> 'sandbox_started')`,
      );
      try {
        await expect(
          repo.attachSandboxResources({
            taskId: lin.id,
            ownerId: "pod-a",
            sandboxId: "s",
            pvcName: "p",
          }),
        ).rejects.toThrow();
        await expect(
          repo.setSandboxId({ taskId: lin.id, ownerId: "pod-a", sandboxId: "s2" }),
        ).rejects.toThrow();
      } finally {
        await db.execute(sql`ALTER TABLE task_events DROP CONSTRAINT test_block`);
      }
      const task = await repo.getById(lin.id);
      expect({ sandboxId: task?.sandboxId, pvcName: task?.pvcName }).toEqual({
        sandboxId: null,
        pvcName: null,
      });
    });
  });

  // Each event is written in its cause's transaction, for a task of any
  // source: a cause that fails to commit leaves no event. A deferred trigger
  // fails the commit after the event's insert has run.
  describe("a cause that fails to commit writes no event", () => {
    const inboxRepo = new InboxRepository();
    // A run killed mid-test can leave a trigger behind.
    const dropTriggers = async () => {
      await db.execute(sql`DROP TRIGGER IF EXISTS test_fail_commit ON tasks`);
      await db.execute(sql`DROP TRIGGER IF EXISTS test_fail_commit ON inbox`);
    };
    beforeAll(async () => {
      await dropTriggers();
      await db.execute(sql`
        CREATE OR REPLACE FUNCTION test_fail_commit() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'commit blocked'; END $$`);
    });
    afterAll(async () => {
      await dropTriggers();
      await db.execute(sql`DROP FUNCTION IF EXISTS test_fail_commit()`);
    });

    async function failingCommit(
      table: "tasks" | "inbox",
      op: "INSERT" | "UPDATE",
      write: () => Promise<unknown>,
    ): Promise<void> {
      await db.execute(
        sql.raw(`CREATE CONSTRAINT TRIGGER test_fail_commit AFTER ${op} ON ${table}
                   DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_fail_commit()`),
      );
      try {
        await expect(write()).rejects.toThrow();
      } finally {
        await dropTriggers();
      }
    }

    const logTypes = async () =>
      [...(await db.execute<{ type: string }>(sql`SELECT type FROM task_events ORDER BY id`))].map(
        (r) => r.type,
      );

    // A Linear task leased to pod-a, and its assignment round's id.
    const linearTask = async () => {
      const t = await assignLinear({ session: "sess-1" });
      await db.execute(sql`UPDATE tasks SET owner_id = 'pod-a' WHERE id = ${t.id}`);
      const [round] = await db.execute<{ id: string }>(
        sql`SELECT id FROM inbox WHERE task_id = ${t.id}`,
      );
      return { id: t.id, roundId: (round as { id: string }).id };
    };

    it("task_created", async () => {
      await failingCommit("tasks", "INSERT", () => assignLinear({ session: "sess-1" }));
      expect(await db.execute(sql`SELECT 1 FROM tasks`)).toHaveLength(0);
      expect(await logTypes()).toEqual([]);
    });

    it("task_restarted, from a re-delegation", async () => {
      await linearTask();
      await failingCommit("tasks", "UPDATE", () => assignLinear({ session: "sess-2" }));
      expect(await logTypes()).toEqual(["task_created"]);
    });

    it("sandbox_started", async () => {
      const t = await linearTask();
      await failingCommit("tasks", "UPDATE", () =>
        repo.attachSandboxResources({
          taskId: t.id,
          ownerId: "pod-a",
          sandboxId: "s",
          pvcName: "p",
        }),
      );
      await failingCommit("tasks", "UPDATE", () =>
        repo.setSandboxId({ taskId: t.id, ownerId: "pod-a", sandboxId: "s" }),
      );
      expect(await logTypes()).toEqual(["task_created"]);
    });

    it("a daemon event", async () => {
      const t = await linearTask();
      const event = {
        seq: 1,
        ts: "2026-10-07T12:00:00Z",
        type: "agent_action",
        inbox_id: t.roundId,
        target_id: "sess-1",
        body: "step",
      } as HarnessEvent;
      await failingCommit("tasks", "UPDATE", () =>
        repo.recordEventCursor({ taskId: t.id, ownerId: "pod-a", event }),
      );
      expect(await logTypes()).toEqual(["task_created"]);
    });

    it("message_queued", async () => {
      const t = await linearTask();
      await failingCommit("inbox", "INSERT", () =>
        inboxRepo.appendFollowUp({
          taskId: t.id,
          message: { source: "linear", kind: "comment", external_id: "a-1", payload: {} },
          replyTargets: [],
          body: "more",
        }),
      );
      expect(await logTypes()).toEqual(["task_created"]);
    });

    it("round_failed", async () => {
      const t = await linearTask();
      await failingCommit("inbox", "UPDATE", () =>
        inboxRepo.failTaskInbox({ taskId: t.id, ownerId: "pod-a", reason: "x" }),
      );
      await failingCommit("inbox", "UPDATE", () =>
        inboxRepo.markFailed({
          inboxId: t.roundId,
          ownerId: "pod-a",
          reason: "r",
          userMessage: "m",
        }),
      );
      expect(await logTypes()).toEqual(["task_created"]);
    });
  });
});
