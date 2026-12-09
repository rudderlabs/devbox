// GitHub REST wrappers + PR-URL parsing. Plain function exports, mirrors
// integrations/linear/client.ts. This is the IMPLEMENTATION module; production
// code and tests import it through the ./client barrel. client.test.ts
// imports it directly because this specifier is never mock.module'd — see
// github.ts and control-plane/README.md (Conventions) for why that matters.
//
// Auth: a bearer token from the GitHub token provider (./token):
// GITHUB_TOKEN_FILE re-read on a TTL, or GITHUB_TOKEN. The control plane is
// not behind iron-proxy, so this is a real token.
//
// Never log the token. Error paths surface HTTP status + a body snippet only.

import { readFileSync } from "node:fs";
import { HttpError, parseRetryAfter, rateLimitWaitMs } from "../http";
import type { Logger } from "../types";
import {
  type GithubTokenProvider,
  type GithubTokenSettings,
  type GithubTokenState,
  githubTokenProvider,
} from "./token";

// The same variable and default as the token minter's (src/githubToken/mint.ts),
// which this folder may not import.
const API_BASE = process.env.GITHUB_API_BASE_URL || "https://api.github.com";

type ReactionContent = "eyes" | "+1" | "heart" | "confused";

let githubToken: GithubTokenProvider | undefined;

// What the integration, or a test, hands the client. Without it the client
// reads the control plane's token settings from the environment itself, since
// GitHub's status is served while the integration is off too.
type Setup = { tokenSettings?: GithubTokenSettings; log?: Pick<Logger, "warn"> };
let setup: Setup = {};
export function configureGithubClient(next: Setup): void {
  setup = next;
  githubToken = undefined;
}

// GITHUB_TOKEN_FILE (a mounted Secret, re-read on a TTL) or GITHUB_TOKEN.
// Core's config has already failed boot when neither is set.
function envTokenSettings(): GithubTokenSettings {
  const file = process.env.GITHUB_TOKEN_FILE?.trim();
  return file ? { file } : { token: process.env.GITHUB_TOKEN ?? "proxy-github-dummy-token" };
}

function tokenProvider(): GithubTokenProvider {
  if (!githubToken) {
    githubToken = githubTokenProvider(setup.tokenSettings ?? envTokenSettings(), {
      readFile: (path) => readFileSync(path, "utf8"),
      now: Date.now,
      warn: (message, meta) => setup.log?.warn(message, meta),
    });
  }
  return githubToken;
}

// The token provider's state, for GET /api/integrations/github.
export function githubTokenState(): GithubTokenState {
  return tokenProvider().state();
}

// Throws, sending nothing, while there is no token: the token file has never
// been readable or is still empty. Usually the minter can't use the App's key,
// which only an operator can fix, so callers drop the send instead of holding
// it. The file is also empty for the minute or so after a new install, before
// the first token is minted; on a new database nothing is sent then, since no
// task can have opened a pull request yet.
function githubHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${tokenProvider()()}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

// One request. Throws an HttpError on non-2xx with status + a truncated body
// snippet (and Retry-After) — the token is never included in the message.
async function githubFetch(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; json: unknown }> {
  const resp = await fetch(`${API_BASE}${path}`, {
    method,
    headers: githubHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await resp.text();
  if (!resp.ok) {
    const snippet = text.slice(0, 500);
    // `?.`: the client tests stub fetch with header-less partial responses.
    const header = (name: string) => resp.headers?.get(name) ?? null;
    // GitHub's rate limit is a 429, or a 403 carrying x-ratelimit-remaining: 0
    // or Retry-After; any other 403 is a refusal. Without Retry-After, a rate
    // limit waits for x-ratelimit-reset (epoch seconds), and at least a minute.
    const rateLimited =
      resp.status === 429 ||
      (resp.status === 403 &&
        (header("x-ratelimit-remaining") === "0" || header("retry-after") !== null));
    throw new HttpError(
      `GitHub ${method} ${path} failed: HTTP ${resp.status} ${snippet}`,
      resp.status,
      parseRetryAfter(header("retry-after")) ??
        (rateLimited ? rateLimitWaitMs(Number(header("x-ratelimit-reset")) * 1000) : undefined),
      rateLimited,
    );
  }
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: resp.status, json };
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

// POST /repos/{owner}/{repo}/issues/{prNumber}/comments — a new top-level PR
// comment. (A PR is an issue for the comments API.)
export async function postIssueComment(
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  signal?: AbortSignal,
): Promise<{ id: number; url: string }> {
  const { json } = await githubFetch(
    "POST",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments`,
    { body },
    signal,
  );
  const r = asRecord(json);
  return { id: Number(r.id), url: String(r.html_url ?? "") };
}

// GitHub refuses a pull request description longer than this.
export const PR_BODY_MAX = 65_536;

// GET /repos/{owner}/{repo}/pulls/{prNumber} — the description, null when the
// pull request has none, and whether the repository it is in is public.
// Anything but an explicit `private: true` counts as public.
export async function getPullRequestBody(
  owner: string,
  repo: string,
  prNumber: number,
  signal?: AbortSignal,
): Promise<{ body: string | null; publicRepo: boolean }> {
  const { json } = await githubFetch(
    "GET",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
    undefined,
    signal,
  );
  const pull = asRecord(json);
  const repository = asRecord(asRecord(pull.base).repo);
  return {
    body: typeof pull.body === "string" ? pull.body : null,
    publicRepo: repository.private !== true,
  };
}

// PATCH /repos/{owner}/{repo}/pulls/{prNumber} — replaces the description.
export async function updatePullRequestBody(
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  signal?: AbortSignal,
): Promise<void> {
  await githubFetch(
    "PATCH",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
    { body },
    signal,
  );
}

// POST /repos/{owner}/{repo}/pulls/{prNumber}/requested_reviewers — request
// review from one or more users. GitHub treats already-requested reviewers as
// idempotent/no-op for our best-effort completion signal.
export async function requestReviewers(
  owner: string,
  repo: string,
  prNumber: number,
  reviewers: string[],
  signal?: AbortSignal,
): Promise<void> {
  await githubFetch(
    "POST",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/requested_reviewers`,
    { reviewers },
    signal,
  );
}

// POST /repos/{owner}/{repo}/pulls/{prNumber}/comments with in_reply_to —
// an in-thread reply to an existing inline review comment.
export async function postReviewCommentReply(
  owner: string,
  repo: string,
  prNumber: number,
  inReplyTo: number,
  body: string,
  signal?: AbortSignal,
): Promise<{ id: number; url: string }> {
  const { json } = await githubFetch(
    "POST",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/comments`,
    { body, in_reply_to: inReplyTo },
    signal,
  );
  const r = asRecord(json);
  return { id: Number(r.id), url: String(r.html_url ?? "") };
}

// POST /repos/{owner}/{repo}/issues/comments/{commentId}/reactions — a 👀 (or
// other) reaction on a top-level issue/PR comment.
export async function addIssueCommentReaction(
  owner: string,
  repo: string,
  commentId: number,
  content: ReactionContent,
  signal?: AbortSignal,
): Promise<void> {
  await githubFetch(
    "POST",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}/reactions`,
    { content },
    signal,
  );
}

// POST /repos/{owner}/{repo}/pulls/comments/{commentId}/reactions — a reaction
// on an inline review comment.
export async function addReviewCommentReaction(
  owner: string,
  repo: string,
  commentId: number,
  content: ReactionContent,
  signal?: AbortSignal,
): Promise<void> {
  await githubFetch(
    "POST",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/comments/${commentId}/reactions`,
    { content },
    signal,
  );
}

// GET /repos/{owner}/{repo}/pulls/{prNumber}/comments — the modern
// "Pull Request Review Comment" list (paginated). Filtered client-side by
// `pull_request_review_id === reviewId` to return only the inline comments
// attached to one submitted review.
//
// The dedicated `/reviews/{reviewId}/comments` endpoint serializes records as
// the *Legacy Review Comment* schema, which leaves `line`/`original_line` null
// even when the comment is line-anchored — only `position` (deprecated diff
// offset) is populated. The modern endpoint serializes the *Pull Request
// Review Comment* schema with `line` set to the file line, which is what the
// sandbox agent needs to address the comment.
export async function getReviewComments(
  owner: string,
  repo: string,
  prNumber: number,
  reviewId: number,
): Promise<
  Array<{
    id: number;
    path: string;
    line: number;
    startLine?: number;
    body: string;
    user: { login: string };
  }>
> {
  const asAnchorLine = (primary: unknown, fallback: unknown): number => {
    const fromPrimary = Number(primary);
    if (Number.isFinite(fromPrimary) && fromPrimary > 0) return fromPrimary;
    const fromFallback = Number(fallback);
    if (Number.isFinite(fromFallback) && fromFallback > 0) return fromFallback;
    return 0;
  };

  const out: Array<{
    id: number;
    path: string;
    line: number;
    startLine?: number;
    body: string;
    user: { login: string };
  }> = [];
  for (let page = 1; ; page++) {
    const { json } = await githubFetch(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/comments?per_page=100&page=${page}`,
    );
    if (!Array.isArray(json) || json.length === 0) break;
    for (const item of json) {
      const r = asRecord(item);
      if (Number(r.pull_request_review_id) !== reviewId) continue;
      const user = asRecord(r.user);
      // `line` is null on an outdated comment — fall back to original_line.
      const line = asAnchorLine(r.line, r.original_line);
      // For multi-line comments, preserve the leading anchor only when GitHub
      // provides one. Do not synthesize it from end-line fallback.
      const startLineRaw = asAnchorLine(r.start_line, r.original_start_line);

      out.push({
        id: Number(r.id),
        path: String(r.path ?? ""),
        line,
        ...(startLineRaw > 0 ? { startLine: startLineRaw } : {}),
        body: String(r.body ?? ""),
        user: { login: String(user.login ?? "") },
      });
    }
    if (json.length < 100) break;
  }
  return out;
}

// GET /orgs/{org}/members?per_page=100 — full member list for a single org.
// Paginated. Returns a Set of numeric user ids — immutable, never re-issued by
// GitHub — so a rename (or the 90-day post-rename handle reclaim) can't grant
// a stranger trust. Needs `read:org` on the token. An empty set is a
// legitimate failure signal (scope-deficient token, wrong org name) —
// callers should treat it as such.
export async function fetchOrgMembers(org: string): Promise<Set<number>> {
  const members = new Set<number>();
  for (let page = 1; ; page++) {
    const { json } = await githubFetch(
      "GET",
      `/orgs/${encodeURIComponent(org)}/members?per_page=100&page=${page}`,
    );
    if (!Array.isArray(json) || json.length === 0) break;
    for (const m of json) {
      const id = Number(asRecord(m).id);
      if (Number.isFinite(id) && id > 0) members.add(id);
    }
    if (json.length < 100) break;
  }
  return members;
}

// POST /repos/{owner}/{repo}/issues/{prNumber}/assignees — add assignees to a
// PR. (A PR is an issue for the assignees API.) Idempotent: re-adding an
// existing assignee is a no-op. GitHub SILENTLY DROPS any login without push
// access to the repo and still returns 201 — so the post-call assignee list is
// returned for the caller to compare requested vs applied.
export async function addPrAssignees(
  owner: string,
  repo: string,
  prNumber: number,
  assignees: string[],
): Promise<{ assigned: string[] }> {
  const { json } = await githubFetch(
    "POST",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/assignees`,
    { assignees },
  );
  const list = asRecord(json).assignees;
  const assigned = Array.isArray(list)
    ? list.map((a) => String(asRecord(a).login ?? "")).filter((login) => login.length > 0)
    : [];
  return { assigned };
}

// GET /user/{id} — resolve an immutable numeric GitHub account id to the
// current login. Ids survive renames and are never re-issued, so this is the
// rename-proof lookup. Throws on 404 (githubFetch); callers catch.
export async function getUserById(
  id: string | number,
  signal?: AbortSignal,
): Promise<{ login: string; id: number }> {
  const { json } = await githubFetch(
    "GET",
    `/user/${encodeURIComponent(String(id))}`,
    undefined,
    signal,
  );
  const r = asRecord(json);
  return { login: String(r.login ?? ""), id: Number(r.id) };
}

// GET /users/{login} — resolve a login to its immutable numeric id, for the
// trusted-user setting. Returns null when the login does not exist (404) so a
// typo leaves that one user untrusted instead of failing the whole trusted set.
// Any other failure throws; callers treat that as transient.
export async function getUserIdByLogin(login: string): Promise<number | null> {
  try {
    const { json } = await githubFetch("GET", `/users/${encodeURIComponent(login)}`);
    const id = Number(asRecord(json).id);
    return Number.isFinite(id) && id > 0 ? id : null;
  } catch (err) {
    if (err instanceof Error && err.message.includes("HTTP 404")) return null;
    throw err;
  }
}

// Parse a github.com PR URL → {owner, repo, prNumber}; null for a non-GitHub
// or malformed URL. The GitHub integration uses it for a new PR's coordinates
// (its onboarding comment and assignee).
//   https://github.com/acme/widgets/pull/42
//     → { owner: "acme", repo: "widgets", prNumber: 42 }
export function parsePrUrl(
  prUrl: string,
): { owner: string; repo: string; prNumber: number } | null {
  const match = prUrl.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  const prNumber = Number(match[3]);
  if (!owner || !repo || !Number.isFinite(prNumber)) return null;
  return { owner, repo, prNumber };
}
