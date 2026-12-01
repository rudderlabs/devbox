// Values the chart must refuse, each with the message a user can act on.
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHART, helmTemplate, integrationEnv, parseManifests, REGISTERED_ONLY, renderWith } from "./render";

const BASE = ["-f", join(import.meta.dir, "values", "base.yaml")];

async function failure(set: string[]): Promise<string> {
  const r = await helmTemplate([...BASE, ...set.flatMap((s) => ["--set", s])]);
  expect(r.code).not.toBe(0);
  return r.stderr;
}

describe("chart validation", () => {
  it.each([
    [["images.controlPlane="], "images.controlPlane is required: the control-plane image repository"],
    [["images.harness="], "images.harness is required: the harness image repository"],
    [["storage.storageClass="], "storage.storageClass is required: the StorageClass for task workspaces"],
    [["storage.volumeSnapshotClass="], "storage.volumeSnapshotClass is required"],
    [["ironProxy.clusterIP="], "ironProxy.clusterIP is required: a free address in the Service range"],
    [["llm.model="], "llm.baseUrl and llm.model are required"],
    [["postgresql.enabled=false"], "database.existingSecret is required when postgresql.enabled is false"],
    [["ingress.webhooks.enabled=true"], "ingress.webhooks.host is required when ingress.webhooks.enabled is true"],
    [["ingress.api.enabled=true"], "ingress.api.host is required when ingress.api.enabled is true"],
    [
      ["gitlab.baseUrl=https://gitlab.example.com"],
      "gitlab.baseUrl is set: secrets.gitlab.existingSecret is required",
    ],
    [
      ["gitlab.git.name=devbox"],
      "gitlab.git: name and email go together (the commit identity for GitLab repos)",
    ],
    [
      ["gitlab.baseUrl=https://gitlab.example.com:8443", "secrets.gitlab.existingSecret=s"],
      "gitlab.baseUrl: must use the default port (443)",
    ],
    [
      ["gitlab.baseUrl=https://user:pw@gitlab.example.com", "secrets.gitlab.existingSecret=s"],
      "gitlab.baseUrl: must not have a query, fragment or credentials",
    ],
    [
      [
        "gitlab.baseUrl=https://gitlab.example.com",
        "secrets.gitlab.existingSecret=s",
        "repos[1].url=https://gitlab.example.com/api.git",
      ],
      // The schema catches a project without a group before validate.yaml does.
      "'/repos/1/url': 'https://gitlab.example.com/api.git' does not match pattern",
    ],
    [
      [
        "integrations.githubApp.enabled=true",
        "integrations.githubApp.appId=1",
        "integrations.githubApp.installationId=2",
        "integrations.githubApp.botLogin=bot",
        "integrations.githubApp.botUserId=3",
        "integrations.githubApp.tokens=devbox",
        "github.trustedUsers={frodo}",
        "gitlab.baseUrl=https://gitlab.example.com",
        "secrets.gitlab.existingSecret=s",
        "repos[0].url=https://gitlab.example.com/acme/api.git",
      ],
      "tokenScope: repos needs at least one GitHub repo in repos (or use tokenScope: installation)",
    ],
    [
      ["repos[1].url=https://gitlab.example.com/acme/api.git"],
      "repos[1].url: must be https://github.com/<owner>/<repo>.git (or, with gitlab.baseUrl, a repo under it)",
    ],
    [["integrations.gitlab.enabled=true"], "integrations.gitlab.enabled is true: gitlab.baseUrl is required"],
    [
      ["integrations.gitlab.enabled=true", "gitlab.baseUrl=https://gitlab.example.com", "secrets.gitlab.existingSecret=s"],
      "integrations.gitlab.enabled is true: integrations.gitlab.botUsername is required",
    ],
    [
      [
        "integrations.gitlab.enabled=true",
        "gitlab.baseUrl=https://gitlab.example.com",
        "secrets.gitlab.existingSecret=s",
        "integrations.gitlab.botUsername=bot",
      ],
      "integrations.gitlab.enabled is true: integrations.gitlab.botUserId is required",
    ],
    [
      [
        "integrations.gitlab.enabled=true",
        "gitlab.baseUrl=https://gitlab.example.com",
        "secrets.gitlab.existingSecret=s",
        "integrations.gitlab.botUsername=bot",
        "integrations.gitlab.botUserId=7",
      ],
      "integrations.gitlab.enabled is true: gitlab.trustedGroups or gitlab.trustedUsers is required",
    ],
    [
      ["gitlab.baseUrl=https://gitlab.example.com", "secrets.gitlab.existingSecret=s", "gitlab.trustedGroups={../x}"],
      'gitlab.trustedGroups: "../x" is not a group path',
    ],
    [
      ["gitlab.baseUrl=https://gitlab.example.com", "secrets.gitlab.existingSecret=s", "repos[1].url=https://other.example.com/acme/api.git"],
      "repos[1].url: must be https://github.com/<owner>/<repo>.git or https://gitlab.example.com/<group>/<project>.git",
    ],
    // A registry host is exact: anything else would aim the password elsewhere.
    ...[
      "https://registry.example.com",
      "registry.example.com:5000",
      "registry.example.com/team",
      "*.example.com",
      "Registry.example.com",
      "registry",
    ].map((host): [string[], string] => [
      [`ironProxy.registries[0].host=${host}`, "ironProxy.registries[0].existingSecret=s"],
      `ironProxy.registries[0].host: must be the registry's host name in lower case, such as registry.example.com, with no scheme, port, path or wildcard (iron-proxy intercepts only port 443), got "${host}"`,
    ]),
    [
      ["ironProxy.registries[0].existingSecret=s"],
      'ironProxy.registries[0].host: must be the registry\'s host name in lower case',
    ],
    [
      ["ironProxy.registries[0].host=registry.example.com"],
      "ironProxy.registries[0].existingSecret is required: a Secret in the release namespace that holds the password for registry.example.com",
    ],
    [
      [
        "ironProxy.registries[0].host=registry.example.com",
        "ironProxy.registries[0].existingSecret=a",
        "ironProxy.registries[1].host=registry.example.com",
        "ironProxy.registries[1].existingSecret=b",
      ],
      "ironProxy.registries[1].host: registry.example.com is listed twice; a host has one credential",
    ],
  ])("refuses %j", async (set, message) => {
    expect(await failure(set)).toContain(message);
  });

  it("refuses a release namespace other than devbox", async () => {
    const r = await helmTemplate(BASE, "default");
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(
      "install the release in namespace devbox (sandboxes run in devbox-sandboxes)",
    );
  });

  it("refuses an unknown top-level value (a typo)", async () => {
    expect(await failure(["storageClass=gp3"])).toContain("storageClass");
  });

  it.each([
    // A misspelt key would otherwise be dropped, and the entry rendered without it.
    ["ironProxy.registries[0].secret=s", "secret"],
    ["ironProxy.registries[0].key=pass word", "key"],
  ])("refuses a registry entry with %s through the schema", async (set, key) => {
    const stderr = await failure([
      "ironProxy.registries[0].host=registry.example.com",
      "ironProxy.registries[0].existingSecret=s",
      set,
    ]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain(key);
  });

  it.each([
    ["ingress.enabled=true", "enabled"],
    ["ingress.paths=all", "paths"],
  ])("rejects the old flat ingress key %s through the schema", async (set, key) => {
    const stderr = await failure([set]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain(key);
  });

  it("refuses unknown keys under integrations.linear", async () => {
    const stderr = await failure(["integrations.linear.clientSecret=x"]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain("clientSecret");
  });

  it("refuses unknown keys under integrations", async () => {
    const stderr = await failure(["integrations.teams.enabled=true"]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain("teams");
  });

  it("refuses unknown keys under integrations.slack and integrations.githubApp", async () => {
    for (const [set, key] of [
      ["integrations.slack.token=x", "token"],
      ["integrations.githubApp.slug=example-devbox", "slug"],
      ["integrations.githubApp.tokenFile=/run/token", "tokenFile"],
    ] as const) {
      const stderr = await failure([set]);
      expect(stderr).toContain("values don't meet the specifications of the schema");
      expect(stderr).toContain(key);
    }
  });

  it("refuses the removed integrations.githubWebhooks", async () => {
    const stderr = await failure(["integrations.githubWebhooks.enabled=true"]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain("githubWebhooks");
  });

  it.each([
    ["integrations.githubApp.botUserId=1.5", "botUserId"],
    ["integrations.githubApp.appId=1.5", "appId"],
    ["integrations.githubApp.installationId=-1", "installationId"],
    ["integrations.githubApp.tokens=minted", "tokens"],
    ["integrations.githubApp.tokenScope=org", "tokenScope"],
    ["integrations.githubApp.ciResults=maybe", "ciResults"],
  ])("refuses %s through the schema", async (set, key) => {
    const stderr = await failure([set]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain(key);
  });

  const APP = {
    "integrations.githubApp.enabled": "true",
    "integrations.githubApp.appId": "123456",
    "integrations.githubApp.installationId": "7890123",
    "integrations.githubApp.botLogin": "example-devbox",
    "integrations.githubApp.botUserId": "1234567",
    "integrations.githubApp.tokens": "devbox",
  };
  const TRUST = ["github.trustedOrgs={example-org}"];
  const appWithout = (key: string) =>
    Object.entries(APP).filter(([k]) => k !== key).map(([k, v]) => `${k}=${v}`);
  const appSet = Object.entries(APP).map(([k, v]) => `${k}=${v}`);

  it.each([
    [["integrations.linear.enabled=true"], "integrations.linear.enabled is true: integrations.linear.clientId is required"],
    [["integrations.slack.enabled=true"], "integrations.slack.enabled is true: integrations.slack.channelId is required"],
    ...["appId", "installationId", "botLogin", "botUserId", "tokens"].map(
      (key) =>
        [
          [...appWithout(`integrations.githubApp.${key}`), ...TRUST],
          `integrations.githubApp.enabled is true: integrations.githubApp.${key} is required`,
        ] as [string[], string],
    ),
    [appSet, "integrations.githubApp.enabled is true: github.trustedOrgs or github.trustedUsers is required"],
    [
      [...appSet, ...TRUST, "secrets.github.existingSecret=example-github-token"],
      "integrations.githubApp.enabled is true: tokens: devbox writes the token Secret itself: remove secrets.github.existingSecret, or use tokens: external",
    ],
  ])("refuses %j", async (set, message) => {
    expect(await failure(set)).toContain(message);
  });

  it("accepts the GitHub App with only trustedUsers", async () => {
    const r = await helmTemplate([...BASE, ...[...appSet, "github.trustedUsers={alice}"].flatMap((s) => ["--set", s])]);
    expect(r.code).toBe(0);
  });

  it("accepts external tokens with the user's token Secret", async () => {
    const set = [
      ...appWithout("integrations.githubApp.tokens"),
      "integrations.githubApp.tokens=external",
      ...TRUST,
      "secrets.github.existingSecret=example-github-token",
    ];
    const r = await helmTemplate([...BASE, ...set.flatMap((s) => ["--set", s])]);
    expect(r.code).toBe(0);
  });

  it("accepts an App registered but not yet installed, and renders it as off", async () => {
    const r = await helmTemplate([...BASE, "--set-json", `integrations.githubApp=${JSON.stringify(REGISTERED_ONLY)}`]);
    expect(r.code).toBe(0);
    const docs = parseManifests(r.stdout);
    expect(Object.keys(docs).filter((k) => k.includes("devbox-github-token"))).toEqual([]);
    expect(integrationEnv(docs)).toEqual({});
  });

  it("refuses narrowed devbox tokens without repos", async () => {
    const r = await helmTemplate([...BASE, ...[...appSet, ...TRUST].flatMap((s) => ["--set", s]), "--set-json", "repos=[]"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(
      "integrations.githubApp.enabled is true: tokenScope: repos needs at least one entry in repos (or use tokenScope: installation)",
    );
  });

  it("refuses external tokens without the user's token Secret", async () => {
    const set = [...appWithout("integrations.githubApp.tokens"), "integrations.githubApp.tokens=external", ...TRUST];
    expect(await failure(set)).toContain(
      "integrations.githubApp.enabled is true: tokens: external needs secrets.github.existingSecret: the Secret your tooling keeps fresh",
    );
  });

  describe("integrations.jira", () => {
    const JIRA = join(import.meta.dir, "values", "jira.yaml");
    const jiraFailure = async (set: string[]) => {
      const r = await helmTemplate([...BASE, "-f", JIRA, ...set.flatMap((s) => ["--set", s])]);
      expect(r.code).not.toBe(0);
      return r.stderr;
    };

    it.each(["siteUrl", "cloudId", "botEmail", "botAccountId", "botName"])(
      "requires %s when enabled",
      async (key) => {
        expect(await jiraFailure([`integrations.jira.${key}=`])).toContain(
          `integrations.jira.enabled is true: integrations.jira.${key} is required`,
        );
      },
    );

    it("a disabled block needs none of them", async () => {
      const r = await helmTemplate([...BASE, "--set", "integrations.jira.siteUrl=https://example.atlassian.net"]);
      expect(r.code).toBe(0);
    });

    it.each([
      ["integrations.jira.apiToken=x", "apiToken"],
      ["integrations.jira.webhookSecret=x", "webhookSecret"],
      ["integrations.jira.siteUrl=http://example.atlassian.net", "siteUrl"],
      ["integrations.jira.cloudId=abc", "cloudId"],
      ["integrations.jira.statuses.review=x", "review"],
    ])("refuses %s through the schema", async (set, key) => {
      const stderr = await jiraFailure([set]);
      expect(stderr).toContain("values don't meet the specifications of the schema");
      expect(stderr).toContain(key);
    });
  });

  describe("integrations.clickup", () => {
    const CLICKUP = join(import.meta.dir, "values", "clickup.yaml");
    const clickupFailure = async (set: string[], setJson: string[] = []) => {
      const r = await helmTemplate([
        ...BASE,
        "-f",
        CLICKUP,
        ...set.flatMap((s) => ["--set", s]),
        ...setJson.flatMap((s) => ["--set-json", s]),
      ]);
      expect(r.code).not.toBe(0);
      return r.stderr;
    };

    it.each([
      ["teamId", 'integrations.clickup.teamId=""'],
      ["botUserId", "integrations.clickup.botUserId=0"],
      ["botName", 'integrations.clickup.botName=""'],
    ])("requires %s when enabled", async (key, unset) => {
      expect(await clickupFailure([], [unset])).toContain(
        `integrations.clickup.enabled is true: integrations.clickup.${key} is required`,
      );
    });

    it("a disabled block needs none of them", async () => {
      const r = await helmTemplate([...BASE, "--set-json", 'integrations.clickup.teamId="9000000000"']);
      expect(r.code).toBe(0);
    });

    it.each([
      ["integrations.clickup.apiToken=x", "apiToken"],
      ["integrations.clickup.webhookSecret=x", "webhookSecret"],
      ["integrations.clickup.teamId=team-1", "teamId"],
      ["integrations.clickup.botUserId=-1", "botUserId"],
      ["integrations.clickup.statuses.review=x", "review"],
    ])("refuses %s through the schema", async (set, key) => {
      const stderr = await clickupFailure([set]);
      expect(stderr).toContain("values don't meet the specifications of the schema");
      expect(stderr).toContain(key);
    });

    it("refuses a teamId given as a number", async () => {
      expect(await clickupFailure([], ["integrations.clickup.teamId=9000000000"])).toContain("teamId");
    });
  });

  it("refuses an unknown provider", async () => {
    expect(await failure(["llm.provider=gemini"])).toContain("provider");
  });

  it("refuses the removed wireApi", async () => {
    expect(await failure(["llm.wireApi=chat"])).toContain("wireApi");
  });

  it("treats a null llm.stages as no overrides", async () => {
    const r = await renderWith(["base.yaml"], ["llm.stages=null"]);
    expect(r["Deployment/devbox/devbox-control-plane"]).toBeDefined();
  });

  it("refuses an unknown LLM stage through the schema", async () => {
    const stderr = await failure(["llm.stages.verification.model=gpt-test"]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain("verification");
  });

  it.each([
    ["openai", "llm.reasoningEffort=max", 'llm.reasoningEffort="max" is not a supported reasoning effort for provider openai; accepted: none, minimal, low, medium, high, xhigh'],
    ["anthropic", "llm.reasoningEffort=none", 'llm.reasoningEffort="none" is not a supported reasoning effort for provider anthropic; accepted: low, medium, high, xhigh, max'],
    ["anthropic", "llm.stages.planReview.reasoningEffort=minimal", 'llm.stages.planReview.reasoningEffort="minimal" is not a supported reasoning effort for provider anthropic; accepted: low, medium, high, xhigh, max'],
  ])("refuses provider-specific effort %s %s", async (provider, effort, message) => {
    const providerSettings = provider === "anthropic"
      ? ["llm.provider=anthropic", "llm.baseUrl=https://api.anthropic.com"]
      : ["llm.provider=openai"];
    expect(await failure([...providerSettings, effort])).toContain(message);
  });

  it.each([
    ["llm.reasoningEffort=High", "llm.reasoningEffort"],
    ["llm.stages.review.reasoningEffort=HIGH", "llm.stages.review.reasoningEffort"],
  ])("refuses non-lower-case effort %s", async (set, path) => {
    const stderr = await failure([set]);
    expect(stderr).toContain("values don't meet the specifications of the schema");
    expect(stderr).toContain(path.split(".").at(-1) as string);
  });

  it.each([
    ["empty stage", "llm.stages.planning.model="],
    ["whitespace-only stage", "llm.stages.planning.model=   "],
    ["whitespace-only global", "llm.model=   "],
  ])("refuses an %s model", async (_name, set) => {
    const stderr = await failure([set]);
    expect(stderr).toContain("model");
  });

  it.each(["/v1", "/v1/", "/proxy/v1"])(
    "refuses an anthropic base URL with the path %s",
    async (path) => {
      expect(
        await failure(["llm.provider=anthropic", `llm.baseUrl=https://api.anthropic.com${path}`]),
      ).toContain(
        "llm.baseUrl: for provider anthropic use the API root without /v1, for example https://api.anthropic.com",
      );
    },
  );

  it("accepts a trusted group whose path segments start with an underscore, as repo URLs may", async () => {
    const r = await helmTemplate([
      ...BASE,
      ...[
        "gitlab.baseUrl=https://gitlab.example.com",
        "secrets.gitlab.existingSecret=s",
        "gitlab.trustedGroups={_platform/_backend}",
      ].flatMap((s) => ["--set", s]),
    ]);
    expect(r.stderr).not.toContain("is not a group path");
    expect(r.code).toBe(0);
  });

  it("vendors the pinned OpenSandbox chart", () => {
    const tgz = readFileSync(join(CHART, "charts", "opensandbox-0.2.2.tgz"));
    expect(createHash("sha256").update(tgz).digest("hex")).toBe(
      "2cab7593551d6887dedd110de1c582152b8139c0ed3390d04597f438d1d6d7c0",
    );
  });
});
