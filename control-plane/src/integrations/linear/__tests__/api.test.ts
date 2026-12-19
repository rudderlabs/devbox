import { afterEach, describe, expect, it, mock } from "bun:test";

const {
  emitAction,
  emitError,
  emitResponse,
  emitThought,
  getIssueHumanAssignee,
  getIssueSlackThread,
  parseLinearIssueIdentifier,
  setIssueStarted,
  uploadIssueAttachment,
} = await import("../api.ts" + "?linear-impl-test");

describe("parseLinearIssueIdentifier", () => {
  it("extracts identifier from a standard Linear issue URL", () => {
    expect(
      parseLinearIssueIdentifier("https://linear.app/example/issue/ABC-2944/test-ticket"),
    ).toBe("ABC-2944");
  });

  it("extracts identifier when URL has no trailing slug", () => {
    expect(parseLinearIssueIdentifier("https://linear.app/example/issue/ABC-2944")).toBe(
      "ABC-2944",
    );
  });

  it("extracts identifier when URL ends in trailing slash", () => {
    expect(parseLinearIssueIdentifier("https://linear.app/example/issue/ABC-2944/")).toBe(
      "ABC-2944",
    );
  });

  it("extracts identifier across multi-letter team prefixes and longer numbers", () => {
    expect(parseLinearIssueIdentifier("https://linear.app/acme/issue/ABC-12345/big-refactor")).toBe(
      "ABC-12345",
    );
  });

  it("upper-cases lowercase identifiers", () => {
    expect(parseLinearIssueIdentifier("https://linear.app/acme/issue/xyz-7/x")).toBe("XYZ-7");
  });

  it("preserves identifier when URL has a query string", () => {
    expect(parseLinearIssueIdentifier("https://linear.app/acme/issue/ABC-2944?utm_source=x")).toBe(
      "ABC-2944",
    );
  });

  it("returns null for non-Linear URLs", () => {
    expect(parseLinearIssueIdentifier("https://example.com/foo/bar")).toBeNull();
  });

  it("returns the raw segment uppercased — parser trusts Linear-formatted input", () => {
    expect(parseLinearIssueIdentifier("https://linear.app/x/issue/notanid/oops")).toBe("NOTANID");
  });

  it("returns null for null", () => {
    expect(parseLinearIssueIdentifier(null)).toBeNull();
  });

  it("returns null for undefined", () => {
    expect(parseLinearIssueIdentifier(undefined)).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(parseLinearIssueIdentifier("")).toBeNull();
  });
});

describe("agent activity emits", () => {
  it("decorates thoughts with the thought emoji", async () => {
    const createAgentActivity = mock(() => Promise.resolve());

    await emitThought({ createAgentActivity } as never, "sess-1", "I'm narrowing the change");

    expect(createAgentActivity).toHaveBeenCalledWith({
      agentSessionId: "sess-1",
      content: { type: "thought", body: "💭 I'm narrowing the change" },
    });
  });

  it("decorates errors with the warning emoji", async () => {
    const createAgentActivity = mock(() => Promise.resolve());

    await emitError({ createAgentActivity } as never, "sess-1", "Build gate failed");

    expect(createAgentActivity).toHaveBeenCalledWith({
      agentSessionId: "sess-1",
      content: { type: "error", body: "⚠️ Build gate failed" },
    });
  });

  it("decorates only the action field for actions", async () => {
    const createAgentActivity = mock(() => Promise.resolve());

    await emitAction({ createAgentActivity } as never, "sess-1", "Provisioning", "infra");

    expect(createAgentActivity).toHaveBeenCalledWith({
      agentSessionId: "sess-1",
      content: { type: "action", action: "⚡ Provisioning", parameter: "infra" },
    });
  });

  it("leaves responses verbatim", async () => {
    const createAgentActivity = mock(() => Promise.resolve());

    await emitResponse({ createAgentActivity } as never, "sess-1", "Final reply");

    expect(createAgentActivity).toHaveBeenCalledWith({
      agentSessionId: "sess-1",
      content: { type: "response", body: "Final reply" },
    });
  });
});

describe("getIssueHumanAssignee", () => {
  // The SDK's issue.assignee getter is a lazy fetch — model it as a promise
  // property on a stub issue. The client is a plain parameter, so no
  // mock.module is needed.
  const clientWithAssignee = (assignee: unknown) =>
    ({ issue: () => Promise.resolve({ assignee: Promise.resolve(assignee) }) }) as never;

  it("projects a human assignee including gitHubUserId and email", async () => {
    const out = await getIssueHumanAssignee(
      clientWithAssignee({
        id: "usr-1",
        name: "Ada Lovelace",
        displayName: "ada",
        email: "ada@acme.com",
        gitHubUserId: "583231",
        app: false,
        isMe: false,
      }),
      "issue-1",
    );
    expect(out).toEqual({
      id: "usr-1",
      name: "Ada Lovelace",
      displayName: "ada",
      email: "ada@acme.com",
      gitHubUserId: "583231",
    });
  });

  it("normalizes a missing gitHubUserId to null", async () => {
    const out = await getIssueHumanAssignee(
      clientWithAssignee({ id: "usr-1", name: "n", displayName: "d", app: false, isMe: false }),
      "issue-1",
    );
    expect(out?.gitHubUserId).toBeNull();
  });

  it("returns null when the issue is unassigned", async () => {
    expect(await getIssueHumanAssignee(clientWithAssignee(undefined), "issue-1")).toBeNull();
  });

  it("returns null when the assignee is the authenticated app user (isMe)", async () => {
    expect(
      await getIssueHumanAssignee(
        clientWithAssignee({ id: "app-1", name: "harness", displayName: "harness", isMe: true }),
        "issue-1",
      ),
    ).toBeNull();
  });

  it("returns null when the assignee is any agent/app user", async () => {
    expect(
      await getIssueHumanAssignee(
        clientWithAssignee({
          id: "app-2",
          name: "bot",
          displayName: "bot",
          app: true,
          isMe: false,
        }),
        "issue-1",
      ),
    ).toBeNull();
  });
});

describe("uploadIssueAttachment", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("uploads bytes to Linear fileUpload target and creates issue attachment", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const fileUpload = mock(() =>
      Promise.resolve({
        success: true,
        uploadFile: {
          uploadUrl: "https://storage.example/upload",
          assetUrl: "https://storage.example/asset/run.tgz",
          headers: [{ key: "x-test", value: "123" }],
        },
      }),
    );
    const createAttachment = mock(() => Promise.resolve());
    const fetchMock = mock(() =>
      Promise.resolve({ ok: true, status: 200 } as Response),
    ) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    await uploadIssueAttachment(
      {
        fileUpload,
        createAttachment,
      } as never,
      {
        issueId: "issue-1",
        title: "Harness run archive",
        subtitle: "Task task-1",
        filename: "harness-run-task-1.tar.gz",
        contentType: "application/gzip",
        bytes,
        metadata: { taskId: "task-1" },
      },
    );

    expect(fileUpload).toHaveBeenCalledWith("application/gzip", "harness-run-task-1.tar.gz", 3);
    expect(fetchMock).toHaveBeenCalledWith("https://storage.example/upload", {
      method: "PUT",
      headers: {
        "Content-Type": "application/gzip",
        "Cache-Control": "public, max-age=31536000",
        "x-test": "123",
      },
      body: bytes,
    });
    expect(createAttachment).toHaveBeenCalledWith({
      issueId: "issue-1",
      title: "Harness run archive",
      subtitle: "Task task-1",
      url: "https://storage.example/asset/run.tgz",
      metadata: { taskId: "task-1" },
    });
  });

  it("throws when storage upload returns non-2xx", async () => {
    const fetchMock = mock(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: () => Promise.resolve("<Error>MalformedSecurityHeader</Error>"),
      } as Response),
    ) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    await expect(
      uploadIssueAttachment(
        {
          fileUpload: () =>
            Promise.resolve({
              success: true,
              uploadFile: {
                uploadUrl: "https://storage.example/upload",
                assetUrl: "https://storage.example/asset/run.tgz",
                headers: [],
              },
            }),
          createAttachment: () => Promise.resolve(),
        } as never,
        {
          issueId: "issue-1",
          title: "Harness run archive",
          filename: "harness-run-task-1.tar.gz",
          contentType: "application/gzip",
          bytes: new Uint8Array([1, 2, 3]),
        },
      ),
    ).rejects.toThrow(/HTTP 400.*MalformedSecurityHeader/);
  });

  it("throws when fileUpload returns success false", async () => {
    await expect(
      uploadIssueAttachment(
        {
          fileUpload: () => Promise.resolve({ success: false, uploadFile: null }),
          createAttachment: () => Promise.resolve(),
        } as never,
        {
          issueId: "issue-1",
          title: "Harness run archive",
          filename: "harness-run-task-1.tar.gz",
          contentType: "application/gzip",
          bytes: new Uint8Array([1, 2, 3]),
        },
      ),
    ).rejects.toThrow(/fileUpload rejected/);
  });
});

describe("setIssueStarted", () => {
  type State = { id: string; name: string; position: number };
  function fakeClient(teamId: string, nodes: State[], nextPage: State[] = []) {
    const workflowStates = mock((_args: unknown) =>
      Promise.resolve({
        nodes: [...nodes],
        pageInfo: { hasNextPage: nextPage.length > 0 },
        async fetchNext() {
          this.nodes.push(...nextPage);
          this.pageInfo.hasNextPage = false;
        },
      }),
    );
    const updateIssue = mock((_id: string, _input: unknown) => Promise.resolve());
    const client = {
      issue: () => Promise.resolve({ team: Promise.resolve({ id: teamId }) }),
      workflowStates,
      updateIssue,
    };
    return { client: client as never, workflowStates, updateIssue };
  }

  it("chooses In Progress even when Blocked comes first in the team's workflow", async () => {
    const f = fakeClient("team-first", [
      { id: "blocked", name: "Blocked", position: 1 },
      { id: "active", name: "In Progress", position: 2 },
      { id: "review", name: "In Review", position: 3 },
    ]);
    await setIssueStarted(f.client, "issue-1");
    expect(f.updateIssue.mock.calls).toEqual([["issue-1", { stateId: "active" }]]);
    expect(f.workflowStates.mock.calls).toEqual([
      [
        {
          filter: { team: { id: { eq: "team-first" } }, type: { eq: "started" } },
          first: 50,
        },
      ],
    ]);
  });

  it("ignores case and surrounding whitespace in the state name", async () => {
    const f = fakeClient("team-case", [
      { id: "review", name: "In Review", position: 1 },
      { id: "active", name: " in PROGRESS ", position: 2 },
    ]);
    await setIssueStarted(f.client, "issue-1");
    expect(f.updateIssue.mock.calls).toEqual([["issue-1", { stateId: "active" }]]);
  });

  it("leaves the issue unchanged when no started state is named In Progress", async () => {
    const f = fakeClient("team-custom", [
      { id: "blocked", name: "Blocked", position: 1 },
      { id: "review", name: "In Review", position: 2 },
      { id: "qa", name: "QA In Progress", position: 3 },
    ]);
    await setIssueStarted(f.client, "issue-1");
    expect(f.updateIssue).not.toHaveBeenCalled();
  });

  it("leaves the issue unchanged when a later page has another match", async () => {
    const f = fakeClient(
      "team-ambiguous",
      [{ id: "first", name: "In Progress", position: 1 }],
      [{ id: "second", name: "IN PROGRESS", position: 2 }],
    );
    await setIssueStarted(f.client, "issue-1");
    expect(f.updateIssue).not.toHaveBeenCalled();
  });

  it("checks the latest workflow when a team renames a state", async () => {
    const states = [{ id: "old", name: "In Progress", position: 1 }];
    const f = fakeClient("team-renamed", states);
    await setIssueStarted(f.client, "issue-1");
    states[0] = { id: "old", name: "Blocked", position: 1 };
    states.push({ id: "new", name: "In Progress", position: 2 });
    await setIssueStarted(f.client, "issue-2");
    expect(f.updateIssue.mock.calls).toEqual([
      ["issue-1", { stateId: "old" }],
      ["issue-2", { stateId: "new" }],
    ]);
  });

  it("throws when the team has no started state", async () => {
    const f = fakeClient("team-none", []);
    await expect(setIssueStarted(f.client, "issue-1")).rejects.toThrow(
      'No workflow state of type "started" for team team-none',
    );
    expect(f.updateIssue).not.toHaveBeenCalled();
  });
});

describe("getIssueSlackThread", () => {
  const SOURCE = "my-slack-app";
  const THREAD = { channel: "C0123456789", threadTs: "1700000000.000100" };
  const OTHER = { channel: "G0987654321", threadTs: "1700000001.000200" };
  // issue.attachments() is a paged fetch, as the SDK's connection: nodes,
  // pageInfo, and fetchNext(), which appends the next page to nodes. `pages`
  // holds each page's metadata; fetched counts the pages asked for.
  const issueWith = (pages: unknown[][]) => {
    const state = { fetched: 1, first: undefined as unknown };
    const page = (i: number) => (pages[i] ?? []).map((metadata) => ({ metadata }));
    const connection = {
      nodes: page(0),
      pageInfo: { hasNextPage: pages.length > 1 },
      async fetchNext() {
        connection.nodes.push(...page(state.fetched));
        state.fetched += 1;
        connection.pageInfo.hasNextPage = state.fetched < pages.length;
        return connection;
      },
    };
    const issue = mock((_id: string) =>
      Promise.resolve({
        attachments: (vars: unknown) => {
          state.first = vars;
          return Promise.resolve(connection);
        },
      }),
    );
    return { client: { issue } as never, issue, state };
  };
  const find = (metadata: unknown[]) =>
    getIssueSlackThread(issueWith([metadata]).client, "issue-1", SOURCE);

  it("returns the channel and thread of the attachment with the configured source", async () => {
    const { client, issue, state } = issueWith([[{ source: SOURCE, ...THREAD, extra: 1 }]]);
    expect(await getIssueSlackThread(client, "issue-1", SOURCE)).toEqual(THREAD);
    expect(issue).toHaveBeenCalledWith("issue-1");
    expect(state).toEqual({ fetched: 1, first: { first: 100 } });
    // A private channel's id.
    expect(await find([{ source: SOURCE, ...OTHER }])).toEqual(OTHER);
  });

  it("takes the first match and skips other attachments", async () => {
    expect(
      await find([{}, null, { source: "another-app", ...OTHER }, { source: SOURCE, ...THREAD }]),
    ).toEqual(THREAD);
    expect(
      await find([
        { source: SOURCE, ...THREAD },
        { source: SOURCE, ...OTHER },
      ]),
    ).toEqual(THREAD);
  });

  it("matches the source exactly", async () => {
    for (const source of ["My-Slack-App", "my-slack-app ", "my-slack", undefined, 7]) {
      expect(await find([{ source, ...THREAD }])).toBeNull();
    }
  });

  it("never guesses from an attachment without the source, such as a Slack link", async () => {
    expect(
      await find([
        { ...THREAD },
        { channelId: THREAD.channel, messages: [{ timestamp: THREAD.threadTs }] },
        "https://example.slack.com/archives/C0123456789/p1700000000000100",
      ]),
    ).toBeNull();
  });

  it.each([
    ["a direct message's id", "D0123456789"],
    ["a user's id", "U0123456789"],
    ["an enterprise user's id", "W0123456789"],
    ["a channel's name", "#general"],
    ["a bare channel name", "general"],
    ["a lowercase id", "c0123456789"],
    ["an id that is too short", "C1234567"],
    ["an id that is too long", `C${"A".repeat(21)}`],
    ["an id with something after it", "C0123456789 "],
    ["an id with a line after it", "C0123456789\nU0123456789"],
    ["empty", ""],
    ["missing", undefined],
    ["a number", 7],
  ])("is no match when the channel is %s", async (_what, channel) => {
    expect(await find([{ source: SOURCE, channel, threadTs: THREAD.threadTs }])).toBeNull();
    // A later attachment with a good shape still matches.
    expect(
      await find([
        { source: SOURCE, channel, threadTs: THREAD.threadTs },
        { source: SOURCE, ...OTHER },
      ]),
    ).toEqual(OTHER);
  });

  it.each([
    ["without a dot", "1700000000"],
    ["without a fraction", "1700000000."],
    ["without seconds", ".000100"],
    ["with two dots", "1700000000.000100.1"],
    ["with letters", "1700000000.00010a"],
    ["a permalink's p-form", "p1700000000000100"],
    ["with a space", " 1700000000.000100"],
    ["with too many digits", `${"1".repeat(13)}.000100`],
    ["empty", ""],
    ["missing", undefined],
    ["a number", 1700000000.0001],
  ])("is no match when the threadTs is %s", async (_what, threadTs) => {
    expect(await find([{ source: SOURCE, channel: THREAD.channel, threadTs }])).toBeNull();
  });

  it("returns null for an issue without attachments", async () => {
    expect(await find([])).toBeNull();
  });

  it("reads every page: finds a match on the second, whatever the order", async () => {
    const filler = Array.from({ length: 100 }, () => ({ source: "another-app", ...OTHER }));
    const { client, state } = issueWith([filler, [{ title: "x" }, { source: SOURCE, ...THREAD }]]);
    expect(await getIssueSlackThread(client, "issue-1", SOURCE)).toEqual(THREAD);
    expect(state.fetched).toBe(2);
  });

  it("stops at the first page with a match, and reads to the last without one", async () => {
    const hit = issueWith([[{ source: SOURCE, ...THREAD }], [{}], [{}]]);
    expect(await getIssueSlackThread(hit.client, "issue-1", SOURCE)).toEqual(THREAD);
    expect(hit.state.fetched).toBe(1);

    const miss = issueWith([[{}], [{}], [{}]]);
    expect(await getIssueSlackThread(miss.client, "issue-1", SOURCE)).toBeNull();
    expect(miss.state.fetched).toBe(3);
  });

  it("reads at most 10 pages: throws when they hold no match and there are more", async () => {
    const pages = Array.from({ length: 12 }, () => [{}]);
    pages[10] = [{ source: SOURCE, ...THREAD }];
    const { client, state } = issueWith(pages);
    await expect(getIssueSlackThread(client, "issue-1", SOURCE)).rejects.toThrow(
      "issue issue-1 has more than 10 attachments; stopped looking for its Slack thread",
    );
    expect(state.fetched).toBe(10);

    // Exactly 10 pages are read to the end.
    const ten = issueWith([
      ...Array.from({ length: 9 }, () => [{}]),
      [{ source: SOURCE, ...THREAD }],
    ]);
    expect(await getIssueSlackThread(ten.client, "issue-1", SOURCE)).toEqual(THREAD);
  });
});
