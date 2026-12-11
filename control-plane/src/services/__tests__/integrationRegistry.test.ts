import { afterEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import type { Task } from "../../db/schema";
import { fakeDefinitions } from "../../integrations/__tests__/fakeIntegrations";
import type {
  HookCtx,
  Integration,
  IntegrationDefinition,
  ReplyTarget,
  Round,
  TaskService,
} from "../../integrations/types";
import type { InboxRepository } from "../../repositories/inbox.repository";
import type { TaskRepository } from "../../repositories/task.repository";

// The real definitions reach the GitHub client, which reads config at import.
mock.module("../../config", () => ({ config: {} }));

const { IntegrationRegistry, parseIntegrationConfigs, TIMEOUT_MS } = await import(
  "../integrationRegistry"
);
const { ReplyHolds } = await import("../replyHolds");
const { RetryableError } = await import("../../integrations/outbound");
const { definitions } = await import("../../integrations");
const { BackgroundWork } = await import("../backgroundWork");
const { logger } = await import("../../logger");

const none = { heldTasks: 0, oldestHoldAgeMs: 0 };
const integration = (status: object = {}): Integration => ({
  async deliver() {},
  async status() {
    return status;
  },
});
// A definition that records the core it was created with.
const definition = (
  name: string,
  over: Partial<IntegrationDefinition> = {},
): IntegrationDefinition & { created: { tasks: TaskService }[] } => {
  const created: { tasks: TaskService }[] = [];
  return {
    name,
    createsTasks: true,
    parseConfig: (env) => env[name],
    create(core) {
      created.push(core);
      return integration({ name });
    },
    disabledStatus: () => ({ off: name }),
    created,
    ...over,
  };
};
// Records each task the TaskServices assign, with its source.
const assigned: { source: string; key: unknown }[] = [];
const taskRepo = {
  assign: mock((p: { source: string; key: unknown }) => {
    assigned.push({ source: p.source, key: p.key });
    return Promise.resolve({ id: "task-1", key: "K-1", result: "created", prevSandboxId: null });
  }),
} as unknown as TaskRepository;
const registry = (
  defs: IntegrationDefinition[],
  env: Record<string, string> = {},
  holds = new ReplyHolds(),
) =>
  new IntegrationRegistry(defs, parseIntegrationConfigs(defs, env), {
    taskRepo,
    inboxRepo: {} as InboxRepository,
    sandboxManager: {} as never,
    background: { track: () => {} },
    holds,
  });

describe("IntegrationRegistry", () => {
  afterEach(() => {
    setSystemTime();
  });

  it("creates only enabled integrations", async () => {
    const a = definition("a");
    const b = definition("b");
    const r = registry([a, b], { b: "on" });
    expect(await r.status("a")).toEqual({ off: "a", holds: none });
    expect(await r.status("b")).toEqual({ name: "b", holds: none });
    expect(a.created).toHaveLength(0);
    expect(b.created).toHaveLength(1);
  });

  it("bounds each call by default: deliver 20 s, onTaskStarted 20 s, onPrOpened 30 s, onRoundFinished 120 s, onPreviewReady 30 s, assignee 15 s, slackThread 15 s", () => {
    expect(TIMEOUT_MS).toEqual({
      deliver: 20_000,
      onTaskStarted: 20_000,
      onPrOpened: 30_000,
      onRoundFinished: 120_000,
      onPreviewReady: 30_000,
      assignee: 15_000,
      slackThread: 15_000,
    });
  });

  it("builds one TaskService per integration, bound to its name, and hands it to that integration", () => {
    const defs = [definition("a"), definition("b"), definition("c")];
    const r = registry(defs, { a: "on", c: "on" });
    expect(["a", "b", "c"].map((name) => r.tasks(name).source)).toEqual(["a", "b", "c"]);
    expect(defs.map((d) => d.created.map((core) => core.tasks))).toEqual([
      [r.tasks("a")],
      [],
      [r.tasks("c")],
    ]);
    expect(() => r.tasks("d")).toThrow("no integration is named d");
  });

  it("a duplicate name fails", () => {
    expect(() => registry([definition("a"), definition("b"), definition("a")])).toThrow(
      "integration a is registered twice",
    );
  });

  it("task sources are the integrations that create tasks, on or off", () => {
    const r = registry(
      [definition("a"), definition("b", { createsTasks: false }), definition("c")],
      {
        a: "on",
        b: "on",
      },
    );
    expect(r.taskSources).toEqual(["a", "c"]);
  });

  it("webhooks are the enabled integrations that take them", async () => {
    const withWebhook = (name: string) =>
      definition(name, {
        create: () => ({ ...integration(), webhook: async () => new Response(name) }),
      });
    const r = registry([withWebhook("a"), withWebhook("b"), definition("c")], { a: "on", c: "on" });
    const hooks = r.webhooks();
    expect(hooks.map((w) => w.name)).toEqual(["a"]);
    expect(await (await (hooks[0] as (typeof hooks)[0]).webhook({} as never)).text()).toBe("a");
  });

  describe("onPreviewReady", () => {
    const preview = {
      url: "https://devbox.example/preview/t/svc/web",
      pageUrl: "https://devbox.example/preview/t",
      primary: "web",
      hasNotes: false,
    };
    const prA = { url: "https://a.example/pr/1", repo: "r", branch: "x" };
    const prB = { url: "https://b.example/pr/2", repo: "r", branch: "x" };
    const seen: unknown[] = [];
    // An integration that records the call; a code host when `hosts`.
    const listener = (name: string, hosts: boolean, fail = false) =>
      definition(name, {
        createsTasks: !hosts,
        create: () => ({
          ...integration(),
          ...(hosts
            ? { hostsPr: (url: string) => url.startsWith(`https://${name}.example/`) }
            : {}),
          onPreviewReady: async (ctx, _task, p, prs) => {
            if (fail) throw new Error("boom");
            seen.push([name, ctx.firstTime, p.url, prs.map((pr) => pr.url)]);
          },
        }),
      });
    const run = async (
      defs: IntegrationDefinition[],
      source: string,
      opts: { firstTime: boolean; prs: (typeof prA)[] },
    ) => {
      seen.length = 0;
      const background = new BackgroundWork();
      const env = Object.fromEntries(defs.map((d) => [d.name, "on"]));
      const r = new IntegrationRegistry(defs, parseIntegrationConfigs(defs, env), {
        taskRepo,
        inboxRepo: {} as InboxRepository,
        sandboxManager: {} as never,
        background,
        holds: new ReplyHolds(),
      });
      r.onPreviewReady({ id: "task-1", source } as never, null, preview, opts);
      await background.drain(new Promise((resolve) => setTimeout(resolve, 500)));
    };

    it("tells the task's own integration, and each code host the pull requests it hosts", async () => {
      const defs = [
        listener("src", false),
        listener("a", true),
        listener("b", true),
        listener("c", true),
      ];
      await run(defs, "src", { firstTime: true, prs: [prA, prB] });
      expect(seen).toEqual([
        ["src", true, preview.url, []],
        ["a", true, preview.url, [prA.url]],
        ["b", true, preview.url, [prB.url]],
      ]);
    });

    it("tells an integration that is both the task's own and a code host once", async () => {
      await run([listener("a", true)], "a", { firstTime: false, prs: [prA] });
      expect(seen).toEqual([["a", false, preview.url, [prA.url]]]);
    });

    it("tells no other task source, and nobody for a source that is off or unknown", async () => {
      await run([listener("src", false), listener("other", false)], "gone", {
        firstTime: true,
        prs: [],
      });
      expect(seen).toEqual([]);
    });

    it("one that fails does not stop the next", async () => {
      await run([listener("src", false, true), listener("a", true)], "src", {
        firstTime: true,
        prs: [prA],
      });
      expect(seen).toEqual([["a", true, preview.url, [prA.url]]]);
    });
  });

  describe("onPrOpenedOnHost", () => {
    const task = { id: "task-1", source: "src" } as never;
    const pr = { url: "https://b.example/pr/1", repo: "r", branch: "x" };
    // A code host's integration: hosts URLs under its own name's domain.
    const host = (name: string, onPrOpened: Integration["onPrOpened"]) =>
      definition(name, {
        createsTasks: false,
        create: () => ({
          ...integration(),
          hostsPr: (url) => url.startsWith(`https://${name}.example/`),
          onPrOpened,
        }),
      });

    it("hands a new PR to the integration that hosts its URL, as a first time, with the task's person to ask for", async () => {
      const seen: unknown[] = [];
      const source = definition("src", {
        create: () => ({
          ...integration(),
          assignee: async () => ({ id: "usr-1", displayName: "ada" }),
        }),
      });
      const a = host("a", async () => {
        seen.push("a");
      });
      const b = host("b", async (ctx, _task, opened) => {
        seen.push(["b", opened.url, ctx.firstTime, await ctx.person()]);
      });
      const r = registry([source, a, b], { src: "on", a: "on", b: "on" });
      await r.onPrOpenedOnHost(task, null, pr);
      expect(seen).toEqual([
        ["b", "https://b.example/pr/1", true, { id: "usr-1", displayName: "ada" }],
      ]);
    });

    it("tracks what the hook hands to ctx.background instead of waiting for it; shutdown drains it", async () => {
      let done = false;
      const b = host("b", async (ctx) => {
        ctx.background(
          new Promise<void>((resolve) =>
            setTimeout(() => {
              done = true;
              resolve();
            }, 20),
          ),
        );
      });
      const background = new BackgroundWork();
      const defs = [definition("src"), b];
      const r = new IntegrationRegistry(
        defs,
        parseIntegrationConfigs(defs, { src: "on", b: "on" }),
        {
          taskRepo,
          inboxRepo: {} as InboxRepository,
          sandboxManager: {} as never,
          background,
          holds: new ReplyHolds(),
        },
      );
      await r.onPrOpenedOnHost(task, null, pr);
      expect(done).toBe(false);
      await background.drain(new Promise((resolve) => setTimeout(resolve, 500)));
      expect(done).toBe(true);
    });

    it("does nothing for a URL no enabled integration hosts: another site, or its host's integration is off", async () => {
      const called = mock(async () => {});
      const defs = () => [definition("src"), host("b", called)];
      await registry(defs(), { src: "on", b: "on" }).onPrOpenedOnHost(task, null, {
        ...pr,
        url: "https://elsewhere.example/pr/1",
      });
      await registry(defs(), { src: "on" }).onPrOpenedOnHost(task, null, pr);
      expect(called).not.toHaveBeenCalled();
    });

    it("never throws: a failure, even a RetryableError, is logged and nothing is held", async () => {
      const error = spyOn(logger, "error").mockImplementation(() => logger);
      try {
        for (const failure of [new Error("host down"), new RetryableError("rate limited")]) {
          const b = host("b", async () => {
            throw failure;
          });
          await registry([definition("src"), b], { src: "on", b: "on" }).onPrOpenedOnHost(
            task,
            null,
            pr,
          );
          expect(error).toHaveBeenLastCalledWith(
            "onPrOpened hook failed",
            expect.objectContaining({
              taskId: "task-1",
              integration: "b",
              message: failure.message,
            }),
          );
        }
      } finally {
        error.mockRestore();
      }
    });
  });

  it("status adds held sends; disabled ones answer disabledStatus(); unknown names have none", async () => {
    const T0 = new Date("2026-10-30T12:00:00Z").getTime();
    const holds = new ReplyHolds();
    setSystemTime(new Date(T0));
    holds.hold("t1", { inbox_id: "i1", seq: 1 }, "github", new RetryableError("HTTP 429"));
    setSystemTime(new Date(T0 + 4_000));
    holds.hold("t2", { inbox_id: "i2", seq: 3 }, "github", new RetryableError("HTTP 429"));
    setSystemTime(new Date(T0 + 5_000));

    const r = registry([definition("linear"), definition("github")], { github: "on" }, holds);
    expect(await r.status("github")).toEqual({
      name: "github",
      holds: { heldTasks: 2, oldestHoldAgeMs: 5_000 },
    });
    expect(await r.status("linear")).toEqual({ off: "linear", holds: none });
    for (const name of ["clickup", "constructor"]) expect(r.status(name)).toBeUndefined();
  });
});

describe("parseIntegrationConfigs", () => {
  it("parses each integration's settings and lets a bad one throw", () => {
    const defs = [definition("a"), definition("b")];
    expect(parseIntegrationConfigs(defs, { b: "x" })).toEqual(
      new Map([
        ["a", undefined],
        ["b", "x"],
      ]),
    );
    const bad = definition("c", {
      parseConfig: () => {
        throw new Error("C_ENABLED must be true or false");
      },
    });
    expect(() => parseIntegrationConfigs([...defs, bad], {})).toThrow(
      "C_ENABLED must be true or false",
    );
  });
});

describe("the integrations this build has", () => {
  it("are linear, github, gitlab, api, jira and clickup; linear, api, jira and clickup create tasks", () => {
    const r = registry([...definitions]);
    expect(definitions.map((d) => d.name)).toEqual([
      "linear",
      "github",
      "gitlab",
      "api",
      "jira",
      "clickup",
    ]);
    expect(r.taskSources).toEqual(["linear", "api", "jira", "clickup"]);
  });

  it("answer their status bodies while off", async () => {
    const r = registry([...definitions]);
    expect(await r.status("linear")).toEqual({ configured: false, holds: none });
    expect(await r.status("github")).toEqual({
      token: expect.objectContaining({ source: "env" }),
      webhooks: { enabled: false, lastWebhookAt: null, ciResults: false },
      holds: none,
    });
    expect(await r.status("gitlab")).toEqual({
      token: expect.any(Object),
      webhooks: { enabled: false, lastWebhookAt: null, ciResults: false },
      holds: none,
    });
    expect(await r.status("api")).toEqual({ enabled: false, holds: none });
    expect(await r.status("jira")).toEqual({ configured: false, holds: none });
    expect(await r.status("clickup")).toEqual({ configured: false, holds: none });
  });

  it("bind each TaskService to its integration; only linear, api, jira and clickup may assign and restart", async () => {
    const r = registry([...definitions]);
    assigned.length = 0;
    const assign = (name: string, target: ReplyTarget) =>
      r.tasks(name).assign({
        externalId: "ext-1",
        key: { hint: "K-1" },
        title: "t",
        description: null,
        flags: [],
        url: () => "https://example.com/1",
        target: () => target,
      });
    await assign("linear", { id: "s", spec: { kind: "linear_session" } });
    await assign("api", { id: "s", spec: { kind: "api_session" } });
    await assign("jira", { id: "1:2", spec: { kind: "jira_issue", issueId: "1" } });
    await assign("clickup", { id: "a:1", spec: { kind: "clickup_task", taskId: "a" } });
    expect(assigned.map((a) => a.source)).toEqual(["linear", "api", "jira", "clickup"]);

    const pr = { kind: "issue_comment", owner: "o", repo: "r", prNumber: 1, commentId: 1 } as const;
    await expect(assign("github", { id: "1", spec: pr })).rejects.toThrow(
      "assign: github creates no tasks",
    );
    await expect(
      r.tasks("github").restart("task-1", {
        title: "t",
        description: null,
        flags: [],
        target: { id: "1", spec: pr },
      }),
    ).rejects.toThrow("restart: github creates no tasks");
    expect(assigned).toHaveLength(4);
  });

  it("are on from their own settings", async () => {
    const env = {
      LINEAR_ENABLED: "true",
      LINEAR_CLIENT_ID: "cid",
      LINEAR_CLIENT_SECRET: "csecret",
      LINEAR_WEBHOOK_SECRET: "wsecret",
      GITHUB_WEBHOOKS_ENABLED: "true",
      GITHUB_WEBHOOK_SECRET: "hook",
      GITHUB_BOT_LOGIN: "my-bot",
      GITHUB_BOT_USER_ID: "42",
      GITHUB_TRUSTED_USERS: "alice",
      API_ENABLED: "true",
    };
    // Linear and GitHub take webhooks only while on; the API has none, so its
    // status tells.
    const r = registry([...definitions], env);
    expect(r.webhooks().map((w) => w.name)).toEqual(["linear", "github"]);
    expect(await r.status("api")).toEqual({ enabled: true, holds: none });
    const apiOnly = registry([...definitions], { API_ENABLED: "true" });
    expect(apiOnly.webhooks()).toEqual([]);
    expect(await apiOnly.status("api")).toEqual({ enabled: true, holds: none });
  });
});

// The wrapped integrations core calls through for(), over enabled linear and
// github integrations built from these parts, or with linear off when
// `linear` is null.
const task = { id: "task-1", source: "linear" } as Task;
const row = (id: string, kind = "assignment", source = "linear") =>
  ({
    id,
    kind,
    source,
    reply_targets: [{ id: "sess-1", spec: { kind: "linear_session" } }],
  }) as unknown as Round;
const target: ReplyTarget = { id: "sess-1", spec: { kind: "linear_session" } };
const reply = { type: "reply", body: "hi" } as const;
const pr = { url: "u", repo: "r", branch: "b", host: null };
const noop: Integration = integration();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const HOOKS = ["onTaskStarted", "onPrOpened", "onRoundFinished", "assignee"] as const;

function wrapped(
  linear: Partial<Integration> | null,
  github: Partial<Integration> = {},
  timeoutMs?: number,
) {
  const inboxRepo = { getAssignment: mock(() => Promise.resolve(row("a-1"))) };
  const background = new BackgroundWork();
  const defs = fakeDefinitions({
    linear: linear && { ...noop, ...linear },
    github: { ...noop, ...github },
  });
  const t = timeoutMs;
  const r = new IntegrationRegistry(
    defs,
    parseIntegrationConfigs(defs, {}),
    {
      taskRepo,
      inboxRepo: inboxRepo as unknown as InboxRepository,
      sandboxManager: {} as never,
      background,
      holds: new ReplyHolds(),
    },
    t === undefined
      ? {}
      : { deliver: t, onTaskStarted: t, onPrOpened: t, onRoundFinished: t, assignee: t },
  );
  return { r, inboxRepo, background };
}

describe("IntegrationRegistry.for: deliver", () => {
  it("hands the message to the integration with an abort signal: ok", async () => {
    const deliver = mock((_ctx: unknown, _target: unknown, _message: unknown) => Promise.resolve());
    const { r } = wrapped({ deliver });
    expect(await r.for("linear").deliver(row("a-1"), target, reply, { taskId: "task-1" })).toBe(
      "ok",
    );
    expect(deliver).toHaveBeenCalledWith(
      { signal: expect.any(AbortSignal), log: logger },
      target,
      reply,
    );
  });

  it("an unknown or disabled integration's send is skipped, logged, and counts as sent", async () => {
    const info = spyOn(logger, "info").mockImplementation(() => logger);
    try {
      const { r } = wrapped(null);
      const meta = { taskId: "task-1" };
      expect(await r.for("linear").deliver(row("a-1"), target, reply, meta)).toBe("ok");
      expect(await r.for("jira").deliver(row("j-1", "comment", "jira"), target, reply, meta)).toBe(
        "ok",
      );
      // A name that is also an Object property is still unknown.
      const proto = row("p-1", "comment", "constructor");
      expect(await r.for("constructor").deliver(proto, target, reply, meta)).toBe("ok");
      expect(info.mock.calls).toEqual([
        [
          "reply skipped: integration unknown or disabled",
          { taskId: "task-1", inboxId: "a-1", source: "linear", targetId: "sess-1" },
        ],
        [
          "reply skipped: integration unknown or disabled",
          { taskId: "task-1", inboxId: "j-1", source: "jira", targetId: "sess-1" },
        ],
        [
          "reply skipped: integration unknown or disabled",
          { taskId: "task-1", inboxId: "p-1", source: "constructor", targetId: "sess-1" },
        ],
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it("any other failure is logged and dropped; a RetryableError is rethrown", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const meta = { taskId: "task-1", eventType: "agent_response" };
      const failing = wrapped({ deliver: () => Promise.reject(new Error("HTTP 500")) });
      expect(await failing.r.for("linear").deliver(row("a-1"), target, reply, meta)).toBe(
        "dropped",
      );
      expect(error.mock.calls).toEqual([
        [
          "deliver reply failed",
          {
            ...meta,
            inboxId: "a-1",
            source: "linear",
            targetId: "sess-1",
            message: "HTTP 500",
            stack: expect.any(String),
          },
        ],
      ]);

      const held = wrapped({ deliver: () => Promise.reject(new RetryableError("HTTP 429")) });
      await expect(held.r.for("linear").deliver(row("a-1"), target, reply, meta)).rejects.toThrow(
        "HTTP 429",
      );
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });
});

describe("IntegrationRegistry.for: hooks", () => {
  it("never throws: a failing hook is logged and yields undefined", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const { r } = wrapped({
        assignee: () => Promise.reject(new RetryableError("token fetch failed")),
      });
      expect(await r.for("linear").assignee(task, { prUrl: "u" })).toBeUndefined();
      expect(error).toHaveBeenCalledWith(
        "assignee hook failed",
        expect.objectContaining({ prUrl: "u", taskId: "task-1", integration: "linear" }),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("slackThread: hands the source to the integration; a failure is logged and yields undefined; undefined without the hook", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const found = { channel: "C1", threadTs: "1.2" };
      const slackThread = mock((_ctx: unknown, _task: Task, _source: string) =>
        Promise.resolve<typeof found | null>(found),
      );
      const { r } = wrapped({ slackThread });
      expect(await r.for("linear").slackThread(task, "my-slack-app", {})).toEqual(found);
      expect(slackThread.mock.calls[0]?.slice(1)).toEqual([task, "my-slack-app"]);

      slackThread.mockRejectedValueOnce(new Error("linear is down"));
      expect(await r.for("linear").slackThread(task, "my-slack-app", { a: 1 })).toBeUndefined();
      expect(error).toHaveBeenCalledWith(
        "slackThread hook failed",
        expect.objectContaining({ a: 1, taskId: "task-1", integration: "linear" }),
      );
      expect(await r.for("github").slackThread(task, "my-slack-app", {})).toBeUndefined();
      expect(await r.for("jira").slackThread(task, "my-slack-app", {})).toBeUndefined();
    } finally {
      error.mockRestore();
    }
  });

  it("skips a disabled or unknown integration's hooks as it does a missing hook: no lookup, no log, never held", async () => {
    const logs = (["info", "warn", "error"] as const).map((level) =>
      spyOn(logger, level).mockImplementation(() => logger),
    );
    try {
      const { r, inboxRepo, background } = wrapped(null);
      for (const name of ["linear", "jira"]) {
        const off = r.for(name);
        expect(await off.assignee(task, {})).toBeUndefined();
        expect(await off.onPrOpened(task, "a-1", pr, true)).toBeUndefined();
        expect(await off.onTaskStarted(task, "a-1", target)).toBeUndefined();
        off.onRoundFinished(task, row("a-1"), "a-1", "completed", true);
      }
      await background.drain(Promise.resolve());
      expect(inboxRepo.getAssignment).not.toHaveBeenCalled();
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });

  it("only deliver and onPrOpened let a RetryableError escape, so only they hold", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const retry = () => Promise.reject(new RetryableError("429"));
      const { r, background } = wrapped({
        deliver: retry,
        onTaskStarted: retry,
        onPrOpened: retry,
        onRoundFinished: retry,
        assignee: retry,
      });
      const linear = r.for("linear");
      await expect(linear.deliver(row("a-1"), target, reply, {})).rejects.toThrow("429");
      await expect(linear.onPrOpened(task, "a-1", pr, true)).rejects.toThrow("429");
      expect(await linear.onTaskStarted(task, "a-1", target)).toBeUndefined();
      expect(await linear.assignee(task, {})).toBeUndefined();
      linear.onRoundFinished(task, row("a-1"), "a-1", null, true);
      await background.drain(sleep(500));
      expect(error.mock.calls.map(([msg]) => msg)).toEqual([
        "onTaskStarted hook failed",
        "assignee hook failed",
        "onRoundFinished hook failed",
      ]);

      // Any other onPrOpened failure is logged and the event goes on.
      const other = wrapped({ onPrOpened: () => Promise.reject(new Error("HTTP 500")) });
      expect(await other.r.for("linear").onPrOpened(task, "a-1", pr, true)).toBeUndefined();
    } finally {
      error.mockRestore();
    }
  });

  it("cuts a hung call at its timeout: the call resolves, the send drops and the signal aborts", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const signals: Record<string, AbortSignal> = {};
      const hang = (name: string) => (ctx: { signal: AbortSignal }) => {
        signals[name] = ctx.signal;
        return new Promise<never>(() => {});
      };
      const { r, background } = wrapped(
        Object.fromEntries(["deliver", ...HOOKS].map((name) => [name, hang(name)])),
        {},
        20,
      );
      const linear = r.for("linear");
      expect(await linear.deliver(row("a-1"), target, reply, {})).toBe("dropped");
      expect(await linear.onTaskStarted(task, "a-1", target)).toBeUndefined();
      expect(await linear.onPrOpened(task, "a-1", pr, true)).toBeUndefined();
      expect(await linear.assignee(task, {})).toBeUndefined();
      linear.onRoundFinished(task, row("a-1"), "a-1", null, true);
      await background.drain(sleep(500));

      expect(Object.keys(signals).sort()).toEqual(["deliver", ...HOOKS].sort());
      for (const signal of Object.values(signals)) expect(signal.aborted).toBe(true);
      expect(
        error.mock.calls.map(([msg, meta]) => [msg, (meta as { message: string }).message]),
      ).toEqual([
        ["deliver reply failed", "timed out after 20 ms"],
        ["onTaskStarted hook failed", "timed out after 20 ms"],
        ["onPrOpened hook failed", "timed out after 20 ms"],
        ["assignee hook failed", "timed out after 20 ms"],
        ["onRoundFinished hook failed", "timed out after 20 ms"],
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("no inbox query unless isCurrent() is called", async () => {
    const { r, inboxRepo, background } = wrapped({
      onTaskStarted: async () => {},
      onPrOpened: async () => {},
      onRoundFinished: async () => {},
      assignee: async () => null,
    });
    const linear = r.for("linear");
    await linear.deliver(row("a-1"), target, reply, {});
    await linear.onTaskStarted(task, "a-1", target);
    await linear.onPrOpened(task, "a-1", pr, true);
    await linear.assignee(task, {});
    linear.onRoundFinished(task, row("c-1", "comment"), "a-1", null, true);
    await background.drain(sleep(500));
    expect(inboxRepo.getAssignment).not.toHaveBeenCalled();
  });

  it("isCurrent() is false when its lookup fails", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      let ctx: HookCtx | undefined;
      const { r, inboxRepo } = wrapped({
        async onPrOpened(c) {
          ctx = c;
        },
      });
      inboxRepo.getAssignment.mockRejectedValue(new Error("connection reset"));
      await r.for("linear").onPrOpened(task, "a-1", pr, true);
      expect(await ctx?.isCurrent()).toBe(false);
      expect(error).toHaveBeenCalledWith(
        "onPrOpened: assignment lookup failed; isCurrent() is false",
        expect.objectContaining({
          taskId: "task-1",
          integration: "linear",
          message: "connection reset",
        }),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("isCurrent() is false without a run, and reads nothing", async () => {
    const ctxs: HookCtx[] = [];
    const { r, inboxRepo } = wrapped({
      async onPrOpened(c) {
        ctxs.push(c);
      },
      async assignee(c) {
        ctxs.push(c);
        return null;
      },
    });
    // An event without an inbox row, and assignee(), which belongs to no run.
    await r.for("linear").onPrOpened(task, null, pr, true);
    await r.for("linear").assignee(task, {});
    expect(await Promise.all(ctxs.map((c) => c.isCurrent()))).toEqual([false, false]);
    expect(inboxRepo.getAssignment).not.toHaveBeenCalled();
  });

  it("isCurrent() reads the task's assignment id on each call: false once a restart rotated it", async () => {
    let ctx: HookCtx | undefined;
    const { r, inboxRepo, background } = wrapped(
      {},
      {
        async onRoundFinished(c) {
          ctx = c;
        },
      },
    );
    // A GitHub review round of the run whose assignment is a-1.
    r.for("github").onRoundFinished(task, row("gh-1", "review", "github"), "a-1", null, true);
    await background.drain(sleep(500));
    expect(await ctx?.isCurrent()).toBe(true);
    inboxRepo.getAssignment.mockResolvedValue(row("a-2"));
    expect(await ctx?.isCurrent()).toBe(false);
    expect(inboxRepo.getAssignment).toHaveBeenCalledTimes(2);
  });

  it("onTaskStarted runs on each fresh-provision attempt, with the given target and run", async () => {
    const calls: [HookCtx, ReplyTarget][] = [];
    const { r, inboxRepo } = wrapped({
      async onTaskStarted(ctx, _task, t) {
        calls.push([ctx, t]);
      },
    });
    // A deferred provision retries the same assignment.
    await r.for("linear").onTaskStarted(task, "a-1", target);
    await r.for("linear").onTaskStarted(task, "a-1", target);
    expect(calls.map(([, t]) => t)).toEqual([target, target]);
    // The caller hands in the assignment's id and target: no lookup of its own.
    expect(inboxRepo.getAssignment).not.toHaveBeenCalled();
    // Its run is that assignment.
    expect(await calls[0]?.[0].isCurrent()).toBe(true);
  });

  it("onRoundFinished runs in BackgroundWork; drain logs hook_abandoned for what is still running", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    try {
      const finished: string[] = [];
      const record = async (_ctx: unknown, _task: Task, round: Round) => {
        finished.push(round.id);
      };
      const { r, background } = wrapped(
        // Outlives the drain deadline below.
        { onRoundFinished: (ctx, t, round) => sleep(200).then(() => record(ctx, t, round)) },
        { onRoundFinished: record },
      );
      r.for("github").onRoundFinished(task, row("gh-1", "review", "github"), "a-1", null, true);
      r.for("linear").onRoundFinished(task, row("a-1"), "a-1", "failed", true);
      await background.drain(sleep(50));

      expect(finished).toEqual(["gh-1"]);
      expect(warn.mock.calls).toEqual([
        [
          "hook abandoned at shutdown",
          { event: "hook_abandoned", taskId: "task-1", hook: "onRoundFinished" },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("IntegrationRegistry.for: routing", () => {
  it("a round goes to its own integration, whichever name it was looked up by", async () => {
    const sent: string[] = [];
    const finished: string[] = [];
    const parts = (name: string): Partial<Integration> => ({
      deliver: async () => {
        sent.push(name);
      },
      onRoundFinished: async () => {
        finished.push(name);
      },
    });
    const { r, background } = wrapped(parts("linear"), parts("github"));
    const githubRound = row("gh-1", "comment", "github");
    expect(await r.for("linear").deliver(githubRound, target, reply, {})).toBe("ok");
    r.for("linear").onRoundFinished(task, githubRound, "a-1", null, true);
    await background.drain(sleep(500));

    expect(sent).toEqual(["github"]);
    expect(finished).toEqual(["github"]);
  });
});
