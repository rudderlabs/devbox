import { beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { LinearClient } from "@linear/sdk";
import type { Task } from "../../db/schema";
import type { TaskRepository } from "../../repositories/task.repository";

// Stub the slack barrel so importing the notifier doesn't pull in the real
// client → ../config (whose required-env checks would throw at import). We
// inject our own `post` into the notifier under test, so this mock only exists
// to satisfy the import and block the config load chain. Full export surface.
// See control-plane/README.md (Conventions).
class SlackRefusedError extends Error {
  constructor(
    _method: string,
    readonly slackError: string,
  ) {
    super(`refused: ${slackError}`);
  }
}
mock.module("../../clients/slack", () => ({
  postSlackMessage: mock(() => Promise.resolve({ ts: "1" })),
  lookupSlackUserIdByEmail: mock(() => Promise.resolve(null)),
  SlackRefusedError,
}));

// The GitHub client, full export surface: the nudge must never call it.
const github = {
  postIssueComment: mock(),
  postReviewCommentReply: mock(),
  addIssueCommentReaction: mock(),
  addReviewCommentReaction: mock(),
  getReviewComments: mock(),
  fetchOrgMembers: mock(),
  addPrAssignees: mock(),
  getUserById: mock(),
  getUserIdByLogin: mock(),
  requestReviewers: mock(),
  getPullRequestBody: mock(),
  updatePullRequestBody: mock(),
  parsePrUrl: mock(),
  githubTokenState: mock(),
};
mock.module("../../integrations/github/client", () => github);

const { SlackNotifierService } = await import("../slackNotifier.service");
const { LinearIntegration } = await import("../../integrations/linear");
const { logger } = await import("../../logger");

type Ctor = ConstructorParameters<typeof SlackNotifierService>;

const PR = { repo: "acme/api", url: "https://github.com/acme/api/pull/1" };

const makeTask = (overrides: Partial<Task> = {}): Task => ({
  id: "task-1",
  source: "linear",
  externalId: "issue-1",
  key: "XYZ-1",
  createdBy: null,
  title: "Fix the thing",
  externalUrl: "https://linear.app/acme/issue/ABC-1/fix",
  metadata: {},
  ownerId: "pod",
  heartbeatAt: new Date(),
  sandboxId: "sbx",
  pvcName: null,
  prUrls: [],
  lastObservedEventSeq: 0,
  previewManifest: null,
  previewReadyAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

describe("SlackNotifierService", () => {
  let post: ReturnType<typeof mock>;
  let assignee: ReturnType<typeof mock>;
  let lookupSlackUser: ReturnType<typeof mock>;
  let getById: ReturnType<typeof mock>;
  let taskRepo: TaskRepository;

  const make = (
    botToken = "xoxb-test",
    channel = "C1",
    preview: Ctor[6] = null,
    thread: Ctor[7] = null,
  ) =>
    new SlackNotifierService(
      taskRepo,
      botToken,
      channel,
      assignee as unknown as Ctor[3],
      post as unknown as Ctor[4],
      lookupSlackUser as unknown as Ctor[5],
      preview,
      thread,
    );

  // The text posted by the single post() call.
  const postedText = (): string => (post.mock.calls[0] as unknown as [{ text: string }])[0].text;

  beforeEach(() => {
    for (const call of Object.values(github)) call.mockClear();
    post = mock(() => Promise.resolve({ ts: "1" }));
    assignee = mock(() => Promise.resolve(null));
    lookupSlackUser = mock(() => Promise.resolve(null));
    getById = mock((id: string) => Promise.resolve(makeTask({ id, prUrls: [PR] })));
    taskRepo = { getById } as unknown as TaskRepository;
  });

  it("posts a ✅ completion into the configured channel with the ticket + PR links", async () => {
    await make().notifyTerminal(makeTask(), "completed");

    expect(post).toHaveBeenCalledTimes(1);
    const arg = (post.mock.calls[0] as unknown as [{ channel: string; threadTs?: string }])[0];
    expect(arg.channel).toBe("C1");
    expect(arg.threadTs).toBeUndefined();
    const text = postedText();
    expect(text).toContain("✅");
    expect(text).toContain("<https://linear.app/acme/issue/ABC-1/fix|Fix the thing>");
    expect(text).toContain("<https://github.com/acme/api/pull/1|acme/api#1>");
  });

  describe("the preview line", () => {
    const ON = { publicBaseUrl: "https://devbox.example", accessNote: "" };
    const manifest = (primary: boolean, notes?: string[]) => ({
      version: 1,
      services: [
        { name: "web", port: 3000, protocol: "http", ...(primary ? { primary: true } : {}) },
      ],
      ...(notes ? { notes } : {}),
    });
    const withPreview = (m: unknown) =>
      getById.mockImplementation((id: string) =>
        Promise.resolve(
          makeTask({ id, prUrls: [PR], previewManifest: m, previewReadyAt: new Date() }),
        ),
      );
    const text = async (
      preview: Ctor[6],
      status: "completed" | "partial_failure" | "no_action" | "failed" = "completed",
    ) => {
      await make("xoxb-test", "C1", preview).notifyTerminal(makeTask(), status, "boom");
      return postedText();
    };

    it("links the primary service, after the PRs", async () => {
      withPreview(manifest(true));
      const t = await text(ON);
      expect(
        t.endsWith("\n*Preview:* <https://devbox.example/preview/task-1/svc/web|live preview>"),
      ).toBe(true);
      expect(t.indexOf("PR for review")).toBeLessThan(t.indexOf("*Preview:*"));
    });

    it("links the page when there is no primary service", async () => {
      withPreview(manifest(false, ["Sign in as demo"]));
      expect(await text(ON)).toContain(
        "*Preview:* <https://devbox.example/preview/task-1|live preview>",
      );
      expect(postedText()).not.toContain("sign-in details");
    });

    it("points to the page for sign-in details when the link goes to a service and there are notes", async () => {
      withPreview(manifest(true, ["Sign in as demo"]));
      expect(await text(ON)).toContain(
        "live preview> (sign-in details: <https://devbox.example/preview/task-1|all services>)",
      );
    });

    it("ends with the access note, as written", async () => {
      withPreview(manifest(true));
      const t = await text({ ...ON, accessNote: "🔒 Needs the <https://x.example|VPN>." });
      expect(t.endsWith("live preview>\n🔒 Needs the <https://x.example|VPN>.")).toBe(true);
    });

    it("is on a failed and a partly failed message too, and not on one with no changes", async () => {
      withPreview(manifest(true));
      expect(await text(ON, "failed")).toContain("*Preview:*");
      post.mockClear();
      expect(await text(ON, "partial_failure")).toContain("*Preview:*");
      post.mockClear();
      expect(await text(ON, "no_action")).not.toContain("*Preview:*");
    });

    it("is absent with previews off, with no preview, and with a manifest that does not fit", async () => {
      withPreview(manifest(true));
      expect(await text(null)).not.toContain("*Preview:*");
      post.mockClear();
      getById.mockImplementation((id: string) => Promise.resolve(makeTask({ id, prUrls: [PR] })));
      expect(await text(ON)).not.toContain("*Preview:*");
      post.mockClear();
      withPreview({ version: 1, services: "x" });
      expect(await text(ON)).not.toContain("*Preview:*");
    });
  });

  it("uses singular 'PR' with no bullet for a single PR", async () => {
    // Default getById returns exactly one PR.
    await make().notifyTerminal(makeTask(), "completed");
    const text = postedText();
    expect(text).toContain(
      "Here is the PR for review: <https://github.com/acme/api/pull/1|acme/api#1>",
    );
    expect(text).not.toContain("•");
    expect(text).not.toContain("Here are the PRs");
  });

  it("uses plural 'PRs' with a bulleted list for multiple PRs", async () => {
    getById.mockResolvedValue(
      makeTask({
        prUrls: [PR, { repo: "acme/web", url: "https://github.com/acme/web/pull/2" }],
      }),
    );
    await make().notifyTerminal(makeTask(), "completed");
    const text = postedText();
    expect(text).toContain("Here are the PRs for review:");
    expect(text).toContain("• <https://github.com/acme/api/pull/1|acme/api#1>");
    expect(text).toContain("• <https://github.com/acme/web/pull/2|acme/web#2>");
  });

  it("uses ⚠️ for partial_failure and still lists PRs", async () => {
    await make().notifyTerminal(makeTask(), "partial_failure");
    const text = postedText();
    expect(text).toContain("⚠️");
    expect(text).toContain("acme/api");
  });

  it("uses 💤 for no_action and omits PR lines", async () => {
    await make().notifyTerminal(makeTask(), "no_action");
    const text = postedText();
    expect(text).toContain("💤");
    expect(text).not.toContain("github.com");
  });

  it("uses ❌ for failed and includes the failure message", async () => {
    await make().notifyTerminal(makeTask(), "failed", "sandbox ran out of memory");
    const text = postedText();
    expect(text).toContain("❌");
    expect(text).toContain("sandbox ran out of memory");
  });

  it("labels the ticket link 'Linear ticket' when the task has no title", async () => {
    getById.mockResolvedValue(makeTask({ title: "", prUrls: [PR] }));
    await make().notifyTerminal(makeTask({ title: "" }), "completed");
    expect(postedText()).toContain("<https://linear.app/acme/issue/ABC-1/fix|Linear ticket>");
  });

  it("re-reads the task for the freshest pr_urls (stale in-memory task had none)", async () => {
    // The task handed in predates the pr_opened write; getById returns the PR.
    await make().notifyTerminal(makeTask({ prUrls: [] }), "completed");
    expect(getById).toHaveBeenCalledWith("task-1");
    expect(postedText()).toContain("github.com/acme/api/pull/1");
  });

  it("still posts using in-memory prUrls when the getById freshness re-read throws", async () => {
    // A DB blip on the optional freshness re-read must NOT drop the whole post —
    // the thread is resolved and the in-memory task already carries the PR.
    getById.mockRejectedValue(new Error("db connection reset"));
    await make().notifyTerminal(makeTask({ prUrls: [PR] }), "completed");
    expect(post).toHaveBeenCalledTimes(1);
    expect(postedText()).toContain("<https://github.com/acme/api/pull/1|acme/api#1>");
  });

  it("no-ops when Slack is disabled (empty token) — never posts", async () => {
    await make("").notifyTerminal(makeTask(), "completed");
    expect(post).not.toHaveBeenCalled();
  });

  it("no-ops when no channel is configured", async () => {
    await make("xoxb-test", "").notifyTerminal(makeTask(), "completed");
    expect(post).not.toHaveBeenCalled();
  });

  it("skips a non-linear task", async () => {
    await make().notifyTerminal(makeTask({ source: "github" as Task["source"] }), "completed");
    expect(post).not.toHaveBeenCalled();
  });

  it("skips an API task", async () => {
    await make().notifyTerminal(makeTask({ source: "api" }), "completed");
    expect(post).not.toHaveBeenCalled();
    expect(assignee).not.toHaveBeenCalled();
  });

  describe("replying in the originating thread", () => {
    const SOURCE = "my-slack-app";
    const THREAD = { channel: "C0987654321", threadTs: "1700000000.000100" };
    let lookup: ReturnType<typeof mock>;
    const threaded = (channel = "C1") =>
      make("xoxb-test", channel, null, {
        source: SOURCE,
        lookup: lookup as unknown as NonNullable<Ctor[7]>["lookup"],
      });
    const posted = () =>
      (post.mock.calls[0] as unknown as [{ channel: string; threadTs?: string }])[0];

    beforeEach(() => {
      lookup = mock(() => Promise.resolve(THREAD));
    });

    it("posts in the thread only, not in the channel, when the ticket names one", async () => {
      await threaded().notifyTerminal(makeTask(), "completed");

      expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1" }), SOURCE, {
        purpose: "slack_thread",
      });
      expect(post).toHaveBeenCalledTimes(1);
      expect(posted()).toMatchObject(THREAD);
      expect(postedText()).toContain("<https://github.com/acme/api/pull/1|acme/api#1>");
    });

    // null: the ticket names no thread. undefined: the registry's answer for
    // an integration without slackThread() and for a failed lookup (logged).
    for (const [what, answer] of [
      ["the ticket names no thread", () => Promise.resolve(null)],
      ["the lookup failed", () => Promise.resolve(undefined)],
      ["the lookup throws", () => Promise.reject(new Error("boom"))],
    ] as const) {
      it(`falls back to the channel when ${what}`, async () => {
        lookup.mockImplementation(answer);
        await threaded().notifyTerminal(makeTask(), "completed");

        expect(post).toHaveBeenCalledTimes(1);
        expect(posted().channel).toBe("C1");
        expect(posted().threadTs).toBeUndefined();
      });

      it(`posts nothing when ${what} and no channel is configured`, async () => {
        lookup.mockImplementation(answer);
        await threaded("").notifyTerminal(makeTask(), "completed");

        expect(post).not.toHaveBeenCalled();
        expect(getById).not.toHaveBeenCalled();
        expect(assignee).not.toHaveBeenCalled();
      });
    }

    it("posts in the thread with no channel configured", async () => {
      await threaded("").notifyTerminal(makeTask(), "failed", "sandbox died");

      expect(post).toHaveBeenCalledTimes(1);
      expect(posted()).toMatchObject(THREAD);
      expect(postedText()).toContain("sandbox died");
    });

    describe("when the reply fails", () => {
      const refused = () =>
        Promise.reject(new SlackRefusedError("chat.postMessage", "thread_not_found"));
      const calls = () =>
        (
          post.mock.calls as unknown as [{ channel: string; threadTs?: string; text: string }][]
        ).map(([arg]) => arg);

      it("posts in the channel instead, once, when Slack refused the reply; logs the refusal", async () => {
        const warn = spyOn(logger, "warn").mockImplementation(() => logger);
        try {
          post.mockImplementationOnce(refused);
          await threaded().notifyTerminal(makeTask(), "completed");

          expect(calls()).toHaveLength(2);
          expect(calls()[0]).toMatchObject(THREAD);
          expect(calls()[1]?.channel).toBe("C1");
          expect(calls()[1]?.threadTs).toBeUndefined();
          expect(calls()[1]?.text).toBe(calls()[0]?.text as string);
          expect(warn).toHaveBeenCalledWith(
            "slack thread reply refused; posting to the channel instead",
            { taskId: "task-1", slackError: "thread_not_found" },
          );
        } finally {
          warn.mockRestore();
        }
      });

      it("throws the refusal, posting nothing more, when no channel is configured", async () => {
        post.mockImplementationOnce(refused);
        await expect(threaded("").notifyTerminal(makeTask(), "completed")).rejects.toThrow(
          "refused: thread_not_found",
        );
        expect(post).toHaveBeenCalledTimes(1);
      });

      it("never posts in the channel after a failure that may have posted the reply", async () => {
        post.mockImplementationOnce(() => Promise.reject(new Error("HTTP 502")));
        await expect(threaded().notifyTerminal(makeTask(), "completed")).rejects.toThrow(
          "HTTP 502",
        );
        expect(post).toHaveBeenCalledTimes(1);
      });

      it("throws the channel post's own failure when that fails too", async () => {
        post.mockImplementationOnce(refused);
        post.mockImplementationOnce(() => Promise.reject(new Error("channel post failed")));
        const warn = spyOn(logger, "warn").mockImplementation(() => logger);
        try {
          await expect(threaded().notifyTerminal(makeTask(), "completed")).rejects.toThrow(
            "channel post failed",
          );
          expect(post).toHaveBeenCalledTimes(2);
        } finally {
          warn.mockRestore();
        }
      });

      it("a reply that succeeded is the only post", async () => {
        await threaded().notifyTerminal(makeTask(), "completed");
        expect(calls()).toHaveLength(1);
      });
    });

    it("never looks a thread up for a task that isn't Linear's, or with no token", async () => {
      await threaded().notifyTerminal(makeTask({ source: "api" }), "completed");
      await make("", "C1", null, {
        source: SOURCE,
        lookup: lookup as unknown as NonNullable<Ctor[7]>["lookup"],
      }).notifyTerminal(makeTask(), "completed");

      expect(lookup).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });

    it("reads the thread from the Linear issue's attachment with the configured source", async () => {
      const attachments = mock(() =>
        Promise.resolve({
          nodes: [
            { metadata: { source: "another-app", channel: "C0000000007", threadTs: "1.1" } },
            { metadata: { source: SOURCE, ...THREAD } },
          ],
          pageInfo: { hasNextPage: false },
        }),
      );
      const issue = mock(() => Promise.resolve({ attachments }));
      const linear = new LinearIntegration(
        { getAuthorizedLinearClient: async () => ({ issue }) as unknown as LinearClient },
        {} as never,
        {} as never,
      );
      lookup.mockImplementation((task: Task, source: string) =>
        linear.slackThread(
          { signal: new AbortController().signal, log: logger, isCurrent: async () => false },
          task,
          source,
        ),
      );

      await threaded().notifyTerminal(makeTask({ prUrls: [] }), "no_action");

      expect(issue).toHaveBeenCalledWith("issue-1");
      expect(posted()).toMatchObject(THREAD);
    });
  });

  describe("connect-GitHub nudge", () => {
    // Linear's assignee() for a member who hasn't connected GitHub in Linear.
    const unmapped = {
      id: "usr-1",
      displayName: "ada",
      email: "ada@acme.com",
      githubAccount: null,
    };
    const mapped = { ...unmapped, githubAccount: "583231" };

    it("appends the nudge when the human assignee has no GitHub connected and PRs exist", async () => {
      assignee.mockResolvedValue(unmapped);
      await make().notifyTerminal(makeTask(), "completed");
      const text = postedText();
      expect(assignee).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1" }), {
        purpose: "slack_nudge",
      });
      expect(text).toContain("⚠️ ada: I couldn't assign the PR to you");
      expect(text).toContain("*Linear → Settings → Connected accounts*");
      // The nudge rides directly under the PR list.
      expect(text.indexOf("Here is the PR for review")).toBeLessThan(
        text.indexOf("I couldn't assign the PR"),
      );
    });

    it("omits the nudge when the assignee is already mapped", async () => {
      assignee.mockResolvedValue(mapped);
      await make().notifyTerminal(makeTask(), "completed");
      expect(postedText()).not.toContain("Connected accounts");
    });

    it("omits the nudge when the platform can't link accounts", async () => {
      const { githubAccount: _, ...unsupported } = unmapped;
      assignee.mockResolvedValue(unsupported);
      await make().notifyTerminal(makeTask(), "completed");
      expect(postedText()).not.toContain("Connected accounts");
    });

    it("omits the nudge when there is no human assignee", async () => {
      assignee.mockResolvedValue(null);
      await make().notifyTerminal(makeTask(), "completed");
      expect(postedText()).not.toContain("Connected accounts");
    });

    it("never checks the assignee when there are no PRs (nothing to assign)", async () => {
      getById.mockResolvedValue(makeTask({ prUrls: [] }));
      await make().notifyTerminal(makeTask(), "completed");
      expect(assignee).not.toHaveBeenCalled();
      expect(postedText()).not.toContain("Connected accounts");
    });

    it("still posts (without the nudge) when the assignee lookup fails", async () => {
      // The registry's assignee() logs the failure and yields undefined.
      assignee.mockResolvedValue(undefined);
      await make().notifyTerminal(makeTask(), "completed");
      expect(post).toHaveBeenCalledTimes(1);
      expect(postedText()).not.toContain("Connected accounts");
    });

    it("appends the nudge on partial_failure and failed too (PRs are listed there)", async () => {
      assignee.mockResolvedValue(unmapped);
      await make().notifyTerminal(makeTask(), "failed", "boom");
      expect(postedText()).toContain("I couldn't assign the PR");
    });

    it("@-mentions the assignee when their Slack id resolves from the Linear email", async () => {
      assignee.mockResolvedValue(unmapped);
      lookupSlackUser.mockResolvedValue("U0ADA");
      await make().notifyTerminal(makeTask(), "completed");
      expect(lookupSlackUser).toHaveBeenCalledWith("ada@acme.com");
      const text = postedText();
      expect(text).toContain("⚠️ <@U0ADA>: I couldn't assign the PR");
      expect(text).not.toContain("⚠️ ada:");
    });

    it("falls back to the display name when the Slack lookup finds nobody", async () => {
      assignee.mockResolvedValue(unmapped);
      lookupSlackUser.mockResolvedValue(null);
      await make().notifyTerminal(makeTask(), "completed");
      expect(postedText()).toContain("⚠️ ada: I couldn't assign the PR");
    });

    it("falls back to the display name when the Slack lookup throws", async () => {
      assignee.mockResolvedValue(unmapped);
      lookupSlackUser.mockRejectedValue(new Error("missing_scope"));
      await make().notifyTerminal(makeTask(), "completed");
      expect(postedText()).toContain("⚠️ ada: I couldn't assign the PR");
    });

    it("never looks up Slack when the assignee is already mapped", async () => {
      assignee.mockResolvedValue(mapped);
      await make().notifyTerminal(makeTask(), "completed");
      expect(lookupSlackUser).not.toHaveBeenCalled();
    });

    it("skips the Slack lookup when the assignee has no email (falls back to name)", async () => {
      assignee.mockResolvedValue({ ...unmapped, email: "" });
      await make().notifyTerminal(makeTask(), "completed");
      expect(lookupSlackUser).not.toHaveBeenCalled();
      expect(postedText()).toContain("⚠️ ada:");
    });

    it("escapes mrkdwn in the display-name fallback (no <!channel> injection)", async () => {
      assignee.mockResolvedValue({ ...unmapped, displayName: "<!channel> <@U999>" });
      lookupSlackUser.mockResolvedValue(null);
      await make().notifyTerminal(makeTask(), "completed");
      const text = postedText();
      expect(text).toContain("&lt;!channel&gt; &lt;@U999&gt;");
      expect(text).not.toContain("<!channel>");
      expect(text).not.toContain("<@U999>");
    });

    it("never checks the assignee on no_action, even when the task carries PRs", async () => {
      // no_action renders no PR section, so there is nothing for the nudge to
      // ride on — the Linear/Slack lookups must be skipped entirely.
      assignee.mockResolvedValue(unmapped);
      getById.mockResolvedValue(makeTask({ prUrls: [PR] }));
      await make().notifyTerminal(makeTask(), "no_action");
      expect(assignee).not.toHaveBeenCalled();
      expect(postedText()).not.toContain("Connected accounts");
    });

    describe("with Linear's assignee", () => {
      // The issue's assignee as Linear returns it, linked to this GitHub
      // account (null: not linked).
      const linearUser = (gitHubUserId: string | null) => ({
        id: "usr-1",
        name: "Ada Lovelace",
        displayName: "ada",
        email: "ada@acme.com",
        gitHubUserId,
        app: false,
        isMe: false,
      });

      for (const [account, nudged] of [
        ["583231", false],
        ["octocat", false],
        [null, true],
        ["", true],
      ] as const) {
        it(`${nudged ? `unlinked (${JSON.stringify(account)}): nudges` : `linked as ${account}: no nudge`}, from one Linear lookup and no GitHub call`, async () => {
          const issue = mock(() =>
            Promise.resolve({ assignee: Promise.resolve(linearUser(account)) }),
          );
          const linear = new LinearIntegration(
            { getAuthorizedLinearClient: async () => ({ issue }) as unknown as LinearClient },
            {} as never,
            {} as never,
          );
          assignee.mockImplementation((task: Task) =>
            linear.assignee(
              { signal: new AbortController().signal, log: logger, isCurrent: async () => false },
              task,
            ),
          );

          await make().notifyTerminal(makeTask(), "completed");

          expect(issue).toHaveBeenCalledTimes(1);
          expect(issue).toHaveBeenCalledWith("issue-1");
          for (const call of Object.values(github)) expect(call).not.toHaveBeenCalled();
          expect(postedText().includes("Connected accounts")).toBe(nudged);
        });
      }
    });
  });
});
