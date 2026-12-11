// The `integrations` block of a deployment's config: each
// integration's `enabled` switch and its non-secret settings. Linear, Jira,
// ClickUp, the GitHub App and GitLab on both platforms; Slack on Kubernetes
// only.
// Secrets never live here, and a secret never turns an integration on: only
// `enabled: true` does. Unknown keys are refused so a typo (or a pasted
// secret) fails loudly.

import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parsePublicUrl } from "./publicUrl";

export type LinearIntegration = { enabled: boolean; clientId?: string };
export type SlackIntegration = {
  enabled: boolean;
  channelId?: string;
  threadAttachmentSource?: string;
};
// The GitHub App and its webhooks, one switch. tokenScope and ciResults
// are always filled with their defaults; the other keys are required only when
// enabled is true.
export type GithubAppIntegration = {
  enabled: boolean;
  appId?: number;
  slug?: string;
  installationId?: number;
  botUserId?: number;
  tokens?: "devbox" | "external";
  tokenScope: "repos" | "installation";
  ciResults: boolean;
  // Compose, tokens "external": the file the user's own process keeps fresh.
  tokenFile?: string;
  // The owning organization's login; absent for an App owned by a user.
  org?: string;
  // A new App registered to replace this one, waiting for its install;
  // only github:setup reads it.
  pending?: PendingGithubApp;
};
// publicUrl: the public URL the new App was set up with, when it differs
// from the saved one; it becomes the deployment's once the App is installed.
export type PendingGithubApp = { appId: number; slug: string; org?: string; publicUrl?: string };
// GitLab webhooks (notes and pipelines on the agent's merge requests). The
// bot is the user the GitLab token belongs to; gitlab:setup fills it in.
// webhookAuth: how deliveries are verified, the signing token (GitLab 19.1+)
// or the legacy secret token; it names the key in the integrations Secret.
export type GitlabIntegration = {
  enabled: boolean;
  botUsername?: string;
  botUserId?: number;
  ciResults: boolean;
  webhookAuth: "signing" | "secret";
};
// Jira Cloud through a service account. botAccountId and botName are what
// GET /myself answered at setup; statuses are the names devbox moves an issue
// to (an absent one means no move).
export type JiraIntegration = {
  enabled: boolean;
  siteUrl?: string;
  cloudId?: string;
  botEmail?: string;
  botAccountId?: string;
  botName?: string;
  statuses?: JiraStatuses;
  allowRestrictedIssues?: boolean;
};
export type JiraStatuses = { started?: string; done?: string; failed?: string };
// ClickUp through a bot member account. teamId is the workspace; botUserId
// and botName (its username, which people @-mention) are what GET /user
// answered at setup; statuses as Jira's, matched case-insensitively per list.
export type ClickupIntegration = {
  enabled: boolean;
  teamId?: string;
  botUserId?: number;
  botName?: string;
  statuses?: JiraStatuses;
};
export type Integrations = {
  linear?: LinearIntegration;
  slack?: SlackIntegration;
  githubApp?: GithubAppIntegration;
  gitlab?: GitlabIntegration;
  jira?: JiraIntegration;
  clickup?: ClickupIntegration;
};

export type EnabledLinear = LinearIntegration & { enabled: true; clientId: string };

// The Linear block when Linear is on; parseIntegrations guarantees its clientId.
export function enabledLinear(i: Integrations): EnabledLinear | undefined {
  const l = i.linear;
  return l?.enabled && l.clientId ? (l as EnabledLinear) : undefined;
}

export type EnabledGithubApp = GithubAppIntegration & {
  enabled: true;
  appId: number;
  slug: string;
  installationId: number;
  botUserId: number;
  tokens: "devbox" | "external";
};

// The GitHub App block when it is on; parseIntegrations guarantees its keys.
export function enabledGithubApp(i: Integrations): EnabledGithubApp | undefined {
  const g = i.githubApp;
  return g?.enabled ? (g as EnabledGithubApp) : undefined;
}

export type EnabledGitlab = GitlabIntegration & {
  enabled: true;
  botUsername: string;
  botUserId: number;
};

// The GitLab block when it is on; parseIntegrations guarantees its keys.
export function enabledGitlab(i: Integrations): EnabledGitlab | undefined {
  const g = i.gitlab;
  return g?.enabled ? (g as EnabledGitlab) : undefined;
}

// The integrations Secret key a GitLab webhook token goes under.
export const gitlabWebhookSecretName = (
  g: Pick<GitlabIntegration, "webhookAuth">,
): "GITLAB_WEBHOOK_SIGNING_TOKEN" | "GITLAB_WEBHOOK_SECRET" =>
  g.webhookAuth === "secret" ? "GITLAB_WEBHOOK_SECRET" : "GITLAB_WEBHOOK_SIGNING_TOKEN";

export type EnabledJira = JiraIntegration & {
  enabled: true;
  siteUrl: string;
  cloudId: string;
  botEmail: string;
  botAccountId: string;
  botName: string;
};

// The Jira block when Jira is on; parseIntegrations guarantees its keys.
export function enabledJira(i: Integrations): EnabledJira | undefined {
  const j = i.jira;
  return j?.enabled ? (j as EnabledJira) : undefined;
}

export type EnabledClickup = ClickupIntegration & {
  enabled: true;
  teamId: string;
  botUserId: number;
  botName: string;
};

// The ClickUp block when ClickUp is on; parseIntegrations guarantees its keys.
export function enabledClickup(i: Integrations): EnabledClickup | undefined {
  const c = i.clickup;
  return c?.enabled ? (c as EnabledClickup) : undefined;
}

type Fail = (msg: string) => never;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
  fail: Fail,
): void {
  const extra = Object.keys(obj).find((k) => !allowed.includes(k));
  if (extra !== undefined) {
    fail(`${field}: unknown key ${JSON.stringify(extra)} (allowed: ${allowed.join(", ")})`);
  }
}

// The block as an object with only `keys` and `enabled`, a boolean.
function block(
  raw: unknown,
  name: string,
  keys: readonly string[],
  fail: Fail,
): { obj: Record<string, unknown>; enabled: boolean } {
  const field = `integrations.${name}`;
  if (!isObject(raw)) return fail(`${field}: must be an object`);
  onlyKeys(raw, ["enabled", ...keys], field, fail);
  if (typeof raw.enabled !== "boolean") return fail(`${field}.enabled: required, true or false`);
  return { obj: raw, enabled: raw.enabled };
}

// A setting: validated when present (even with the integration off), and
// required when it is on.
function setting<T>(
  b: { obj: Record<string, unknown>; enabled: boolean },
  field: string,
  key: string,
  parse: (v: unknown, field: string) => T,
  fail: Fail,
): T | undefined {
  const f = `${field}.${key}`;
  if (b.obj[key] === undefined) {
    return b.enabled ? fail(`${f}: required when enabled is true`) : undefined;
  }
  return parse(b.obj[key], f);
}

const nonEmpty =
  (fail: Fail) =>
  (v: unknown, field: string): string =>
    typeof v === "string" && v.trim() ? v.trim() : fail(`${field}: must be a non-empty string`);

const positiveInt =
  (fail: Fail) =>
  (v: unknown, field: string): number =>
    typeof v === "number" && Number.isInteger(v) && v > 0
      ? v
      : fail(`${field}: must be a positive integer`);

function parseLinear(raw: unknown, fail: Fail): LinearIntegration {
  const f = "integrations.linear";
  // The public URL is the deployment's, not Linear's.
  if (isObject(raw) && "publicUrl" in raw) {
    return fail(
      `${f}: unknown key "publicUrl" (allowed: enabled, clientId); moved to the top-level publicUrl`,
    );
  }
  const b = block(raw, "linear", ["clientId"], fail);
  const out: LinearIntegration = { enabled: b.enabled };
  const clientId = setting(b, f, "clientId", nonEmpty(fail), fail);
  if (clientId !== undefined) out.clientId = clientId;
  return out;
}

function parseSlack(raw: unknown, fail: Fail): SlackIntegration {
  const f = "integrations.slack";
  const b = block(raw, "slack", ["channelId", "threadAttachmentSource"], fail);
  // Each is checked when present; on, one of the two is required.
  const optional = (key: string) =>
    b.obj[key] === undefined ? undefined : nonEmpty(fail)(b.obj[key], `${f}.${key}`);
  const channelId = optional("channelId");
  const threadAttachmentSource = optional("threadAttachmentSource");
  if (b.enabled && channelId === undefined && threadAttachmentSource === undefined) {
    return fail(`${f}: channelId or threadAttachmentSource is required when enabled is true`);
  }
  return {
    enabled: b.enabled,
    ...(channelId !== undefined ? { channelId } : {}),
    ...(threadAttachmentSource !== undefined ? { threadAttachmentSource } : {}),
  };
}

function parseGithubApp(
  raw: unknown,
  fail: Fail,
  platform: "compose" | "k8s",
): GithubAppIntegration {
  const f = "integrations.githubApp";
  const b = block(
    raw,
    "githubApp",
    [
      "appId",
      "slug",
      "installationId",
      "botUserId",
      "tokens",
      "tokenScope",
      "ciResults",
      "tokenFile",
      "org",
      "pending",
    ],
    fail,
  );
  const appId = setting(b, f, "appId", positiveInt(fail), fail);
  const slug = setting(b, f, "slug", nonEmpty(fail), fail);
  const installationId = setting(b, f, "installationId", positiveInt(fail), fail);
  const botUserId = setting(b, f, "botUserId", positiveInt(fail), fail);
  const tokens = setting(
    b,
    f,
    "tokens",
    (v, field) =>
      v === "devbox" || v === "external" ? v : fail(`${field}: must be "devbox" or "external"`),
    fail,
  );
  const tokenScope = b.obj.tokenScope === undefined ? "repos" : b.obj.tokenScope;
  if (tokenScope !== "repos" && tokenScope !== "installation") {
    return fail(`${f}.tokenScope: must be "repos" or "installation"`);
  }
  const ciResults = b.obj.ciResults === undefined ? true : b.obj.ciResults;
  if (typeof ciResults !== "boolean") return fail(`${f}.ciResults: must be true or false`);
  const org = b.obj.org === undefined ? undefined : nonEmpty(fail)(b.obj.org, `${f}.org`);
  const pending = b.obj.pending === undefined ? undefined : parsePending(b.obj.pending, fail);
  let tokenFile: string | undefined;
  if (b.obj.tokenFile !== undefined) {
    if (platform === "k8s") {
      return fail(`${f}.tokenFile: Compose only; on Kubernetes use secrets.github.existingSecret`);
    }
    tokenFile = nonEmpty(fail)(b.obj.tokenFile, `${f}.tokenFile`);
    if (!tokenFile.startsWith("/")) return fail(`${f}.tokenFile: must be an absolute path`);
    const bad = (why: string) => fail(`${f}.tokenFile ${tokenFile}: ${why}`);
    // Compose's short volume syntax splits on these.
    if (/[:,]/.test(tokenFile)) return bad(`the path can't contain ":" or ","`);
    const dir = dirname(resolve(tokenFile));
    if (dir === "/" || dir === resolve(homedir())) {
      return bad(
        "keep the token file in a directory of its own (its whole directory is mounted into the containers)",
      );
    }
  } else if (b.enabled && tokens === "external" && platform === "compose") {
    return fail(`${f}.tokenFile: required with tokens "external" on Compose`);
  }
  return {
    enabled: b.enabled,
    ...(appId !== undefined ? { appId } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(installationId !== undefined ? { installationId } : {}),
    ...(botUserId !== undefined ? { botUserId } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    tokenScope,
    ciResults,
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    ...(org !== undefined ? { org } : {}),
    ...(pending !== undefined ? { pending } : {}),
  };
}

function parsePending(raw: unknown, fail: Fail): PendingGithubApp {
  const f = "integrations.githubApp.pending";
  if (!isObject(raw)) return fail(`${f}: must be an object`);
  onlyKeys(raw, ["appId", "slug", "org", "publicUrl"], f, fail);
  const appId = positiveInt(fail)(raw.appId, `${f}.appId`);
  const slug = nonEmpty(fail)(raw.slug, `${f}.slug`);
  const org = raw.org === undefined ? undefined : nonEmpty(fail)(raw.org, `${f}.org`);
  const publicUrl =
    raw.publicUrl === undefined ? undefined : parsePublicUrl(raw.publicUrl, `${f}.publicUrl`, fail);
  return {
    appId,
    slug,
    ...(org !== undefined ? { org } : {}),
    ...(publicUrl !== undefined ? { publicUrl } : {}),
  };
}

function parseGitlab(raw: unknown, fail: Fail): GitlabIntegration {
  const f = "integrations.gitlab";
  const b = block(raw, "gitlab", ["botUsername", "botUserId", "ciResults", "webhookAuth"], fail);
  const botUsername = setting(b, f, "botUsername", nonEmpty(fail), fail);
  const botUserId = setting(b, f, "botUserId", positiveInt(fail), fail);
  const ciResults = b.obj.ciResults === undefined ? true : b.obj.ciResults;
  if (typeof ciResults !== "boolean") return fail(`${f}.ciResults: must be true or false`);
  const webhookAuth = b.obj.webhookAuth === undefined ? "signing" : b.obj.webhookAuth;
  if (webhookAuth !== "signing" && webhookAuth !== "secret") {
    return fail(`${f}.webhookAuth: must be "signing" or "secret"`);
  }
  return {
    enabled: b.enabled,
    ...(botUsername !== undefined ? { botUsername } : {}),
    ...(botUserId !== undefined ? { botUserId } : {}),
    ciResults,
    webhookAuth,
  };
}

// The shapes the control plane accepts (src/integrations/jira/config.ts).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JIRA_ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

// The site as a bare https origin, as the control plane wants it; undefined
// for anything else.
export function jiraSiteOrigin(raw: string): string | undefined {
  const url = URL.parse(raw.trim());
  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
    ? url.origin
    : undefined;
}

// The statuses an issue or task is moved to, each optional.
const statusesOf =
  (fail: Fail) =>
  (v: unknown, field: string): JiraStatuses => {
    if (!isObject(v)) return fail(`${field}: must be an object`);
    onlyKeys(v, ["started", "done", "failed"], field, fail);
    const out: JiraStatuses = {};
    for (const key of ["started", "done", "failed"] as const) {
      if (v[key] !== undefined) out[key] = nonEmpty(fail)(v[key], `${field}.${key}`);
    }
    return out;
  };

function parseJira(raw: unknown, fail: Fail): JiraIntegration {
  const f = "integrations.jira";
  const b = block(
    raw,
    "jira",
    [
      "siteUrl",
      "cloudId",
      "botEmail",
      "botAccountId",
      "botName",
      "statuses",
      "allowRestrictedIssues",
    ],
    fail,
  );
  const shaped =
    (test: (v: string) => boolean, what: string) =>
    (v: unknown, field: string): string => {
      const s = nonEmpty(fail)(v, field);
      return test(s) ? s : fail(`${field}: must be ${what}`);
    };
  const siteUrl = setting(
    b,
    f,
    "siteUrl",
    (v, field) =>
      (typeof v === "string" ? jiraSiteOrigin(v) : undefined) ??
      fail(`${field}: must be an https origin such as https://example.atlassian.net`),
    fail,
  );
  const cloudId = setting(
    b,
    f,
    "cloudId",
    shaped((s) => UUID.test(s), "a UUID"),
    fail,
  );
  const botEmail = setting(
    b,
    f,
    "botEmail",
    shaped((s) => /^[^\s@]+@[^\s@]+$/.test(s), "an email address"),
    fail,
  );
  const botAccountId = setting(
    b,
    f,
    "botAccountId",
    shaped((s) => JIRA_ACCOUNT_ID.test(s), "a Jira account id"),
    fail,
  );
  const botName = setting(b, f, "botName", nonEmpty(fail), fail);
  const optional = <T>(key: string, parse: (v: unknown, field: string) => T): T | undefined =>
    b.obj[key] === undefined ? undefined : parse(b.obj[key], `${f}.${key}`);
  const statuses = optional("statuses", statusesOf(fail));
  const allowRestricted = optional("allowRestrictedIssues", (v, field) =>
    typeof v === "boolean" ? v : fail(`${field}: must be true or false`),
  );
  return {
    enabled: b.enabled,
    ...(siteUrl !== undefined ? { siteUrl } : {}),
    ...(cloudId !== undefined ? { cloudId } : {}),
    ...(botEmail !== undefined ? { botEmail } : {}),
    ...(botAccountId !== undefined ? { botAccountId } : {}),
    ...(botName !== undefined ? { botName } : {}),
    ...(statuses !== undefined ? { statuses } : {}),
    ...(allowRestricted !== undefined ? { allowRestrictedIssues: allowRestricted } : {}),
  };
}

function parseClickup(raw: unknown, fail: Fail): ClickupIntegration {
  const f = "integrations.clickup";
  const b = block(raw, "clickup", ["teamId", "botUserId", "botName", "statuses"], fail);
  const teamId = setting(
    b,
    f,
    "teamId",
    (v, field) =>
      typeof v === "string" && /^[0-9]+$/.test(v)
        ? v
        : fail(`${field}: must be a ClickUp workspace id, a string of digits`),
    fail,
  );
  const botUserId = setting(b, f, "botUserId", positiveInt(fail), fail);
  const botName = setting(b, f, "botName", nonEmpty(fail), fail);
  const statuses =
    b.obj.statuses === undefined ? undefined : statusesOf(fail)(b.obj.statuses, `${f}.statuses`);
  return {
    enabled: b.enabled,
    ...(teamId !== undefined ? { teamId } : {}),
    ...(botUserId !== undefined ? { botUserId } : {}),
    ...(botName !== undefined ? { botName } : {}),
    ...(statuses !== undefined ? { statuses } : {}),
  };
}

const K8S_ONLY = ["slack"] as const;

export function parseIntegrations(
  raw: unknown,
  fail: Fail,
  opts: { platform: "compose" | "k8s" },
): Integrations {
  if (raw === undefined) return {};
  if (!isObject(raw)) return fail("integrations: must be an object");
  if ("githubWebhooks" in raw) {
    return fail(
      "integrations.githubWebhooks: replaced by integrations.githubApp; run bun run github:setup",
    );
  }
  if (opts.platform === "compose") {
    const k8sOnly = K8S_ONLY.find((name) => name in raw);
    if (k8sOnly)
      return fail(`integrations.${k8sOnly}: supported on Kubernetes only (the target file)`);
    onlyKeys(raw, ["linear", "githubApp", "gitlab", "jira", "clickup"], "integrations", fail);
  } else {
    onlyKeys(
      raw,
      ["linear", ...K8S_ONLY, "gitlab", "githubApp", "jira", "clickup"],
      "integrations",
      fail,
    );
  }
  const out: Integrations = {};
  if (raw.linear !== undefined) out.linear = parseLinear(raw.linear, fail);
  if (raw.slack !== undefined) out.slack = parseSlack(raw.slack, fail);
  if (raw.githubApp !== undefined) {
    out.githubApp = parseGithubApp(raw.githubApp, fail, opts.platform);
  }
  if (raw.gitlab !== undefined) out.gitlab = parseGitlab(raw.gitlab, fail);
  if (raw.jira !== undefined) out.jira = parseJira(raw.jira, fail);
  if (raw.clickup !== undefined) out.clickup = parseClickup(raw.clickup, fail);
  return out;
}
