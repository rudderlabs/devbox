import { lookupSlackUserIdByEmail, postSlackMessage, SlackRefusedError } from "../clients/slack";
import type { Task } from "../db/schema";
import type { PreviewRef, SlackThread } from "../integrations/types";
import { logger } from "../logger";
import type { TaskRepository } from "../repositories/task.repository";
import { parsePreviewManifest } from "../types/preview";
import type { WrappedIntegration } from "./integrationRegistry";
import { previewRef } from "./previewLinks";

// Terminal-state granularity. `completed | partial_failure | no_action` come
// from the sandbox `completed` event's status field; `failed` is used by both
// the event status "failed" (a soft daemon failure) and the control-plane hard
// failure path (failTask).
export type TerminalStatus = "completed" | "partial_failure" | "no_action" | "failed";

type PrUrlEntry = { repo: string; url: string };

// Posts a single task-completion update to Slack (a message per Linear-sourced
// task): as a reply in the Slack thread the task's ticket was created from,
// when thread replies are on and the ticket names one, and otherwise (also
// when Slack refuses that reply) to the configured channel. Disabled unless a bot token and somewhere to post (a
// channel, thread replies, or both) are configured.
//
// Best-effort by contract: callers run it in BackgroundWork, which shutdown
// drains, and log its failure themselves. A Slack outage or a missing thread
// must never affect task dispatch or teardown.
export class SlackNotifierService {
  constructor(
    private readonly taskRepo: TaskRepository,
    // config.slack.botToken in production. Empty ⇒ Slack disabled (no-op).
    // Injected (not read from config) so the notifier is testable without
    // mocking the config module.
    private readonly botToken: string,
    // config.slack.channel in production. Empty ⇒ nothing is posted for a task
    // without an originating thread (Slack disabled when `thread` is null too).
    private readonly channel: string,
    // The task's own integration's assignee(), for the connect-GitHub nudge.
    private readonly assignee: WrappedIntegration["assignee"],
    // Injected for testability; default to the real implementations.
    private readonly post: typeof postSlackMessage = postSlackMessage,
    private readonly lookupSlackUser: typeof lookupSlackUserIdByEmail = lookupSlackUserIdByEmail,
    // Set when previews are on (config.preview): the base of the preview
    // links, and the note on who can open them. Null: no message has a
    // preview line.
    private readonly preview: { publicBaseUrl: string; accessNote: string } | null = null,
    // Set when thread replies are on (config.slack.threadAttachmentSource):
    // the attachment source to look for, and the task's own integration's
    // slackThread(). Null: every message goes to the channel.
    private readonly thread: {
      source: string;
      lookup: WrappedIntegration["slackThread"];
    } | null = null,
  ) {}

  async notifyTerminal(task: Task, status: TerminalStatus, message?: string): Promise<void> {
    if (!this.enabledFor(task)) return;
    // Where the message goes: the originating thread only, when there is one,
    // else the channel. Neither: nothing to post, so nothing else is looked up.
    const thread = await this.originThread(task);
    if (!thread && !this.channel) return;

    // Re-read for the freshest pr_urls — the in-memory task handed in from the
    // reconcile loop can predate the pr_opened write that appended the PR. This
    // is only an optimization: on a DB blip (getById rejects) degrade to the
    // in-memory task.prUrls rather than dropping the whole best-effort post —
    // the thread is already resolved and the PR data is in hand.
    const fresh = await this.taskRepo.getById(task.id).catch(() => null);
    const t = fresh ?? task;
    const prUrls = parsePrUrls(t.prUrls);
    // Nudge shown alongside PR links when the ticket's human assignee hasn't
    // connected GitHub in Linear — the PR couldn't be assigned to them (the
    // GitHub integration's assignee mirror skipped with no_github_mapping) and
    // self-service is the only fix. Re-checked lazily here so a user who
    // connected mid-run isn't nagged. Skipped for no_action, whose message
    // renders no PR section for the nudge to ride on.
    const wantsNudge = status !== "no_action" && prUrls.length > 0;
    const connectNote = wantsNudge ? await this.connectGitHubNote(t) : "";

    // The same read that has the freshest pr_urls has the preview.
    const text = buildMessage(status, t, prUrls, connectNote, this.previewLine(t), message);
    if (thread) {
      try {
        await this.post({ channel: thread.channel, threadTs: thread.threadTs, text });
        return;
      } catch (err) {
        // The channel gets the message only when Slack refused the reply (the
        // thread is gone, its channel is archived, the bot isn't in it), which
        // means nothing was posted. After any other failure the reply may be
        // there, so it is thrown like a failed channel post, as is a refusal
        // with no channel to go to.
        if (!this.channel || !(err instanceof SlackRefusedError)) throw err;
        logger.warn("slack thread reply refused; posting to the channel instead", {
          taskId: t.id,
          slackError: err.slackError,
        });
      }
    }
    await this.post({ channel: this.channel, text });
  }

  // The Slack thread the task's ticket was created from, or null: thread
  // replies are off, the ticket names none, the task's integration can't tell,
  // or the lookup failed (the registry logs it; never blocks the post).
  private async originThread(task: Task): Promise<SlackThread | null> {
    if (!this.thread) return null;
    const found = await this.thread
      .lookup(task, this.thread.source, { purpose: "slack_thread" })
      .catch(() => null);
    return found ?? null;
  }

  // "" when there is nothing to nag about: no human assignee, already linked,
  // or the lookup failed (the registry logs it; never blocks the post). Only
  // whether an account is linked matters, so this is one Linear lookup and no
  // GitHub call.
  private async connectGitHubNote(task: Task): Promise<string> {
    const person = await this.assignee(task, { purpose: "slack_nudge" });
    if (person?.githubAccount !== null) return "";
    // @-mention the assignee so the nudge notifies them (Slack only pings
    // members of the channel — a non-member renders un-notified). Linear and
    // Slack share the org email, so lookupByEmail is reliable here (it's only
    // GitHub where personal emails diverge — the whole reason for this nudge).
    // Degrades to the plain display name on any lookup miss (users_not_found,
    // bot missing the users:read.email scope, transport error). displayName
    // is member-editable — escape it so it can't inject mrkdwn (<!channel>,
    // forged <@mentions>, disguised links) into a trusted bot message.
    const slackId = person.email
      ? await this.lookupSlackUser(person.email).catch(() => null)
      : null;
    const mention = slackId ? `<@${slackId}>` : escapeMrkdwn(person.displayName);
    return (
      `\n⚠️ ${mention}: I couldn't assign the PR to you — your GitHub account ` +
      "isn't connected in Linear. Connect it under *Linear → Settings → Connected accounts* " +
      "and future PRs will be assigned to you automatically."
    );
  }

  // The preview line of a message, or "" when previews are off or the task
  // has reported none.
  private previewLine(task: Task): string {
    if (!this.preview || !task.previewReadyAt) return "";
    const manifest = parsePreviewManifest(task.previewManifest);
    if (!manifest) return "";
    return previewSection(
      previewRef(task.id, manifest, this.preview.publicBaseUrl),
      this.preview.accessNote,
    );
  }

  // Common gate for every Slack post: a token and somewhere to post (a
  // channel, or thread replies) are provisioned and the task is Linear-sourced.
  private enabledFor(task: Task): boolean {
    if (!this.botToken || (!this.channel && !this.thread)) return false;
    return task.source === "linear";
  }
}

// ──────────────────── module-private helpers ────────────────────

// pr_urls is an untyped jsonb array of {repo, url, branch, commit_sha}. Defend
// against a malformed shape — a notification is never worth throwing over.
function parsePrUrls(raw: unknown): PrUrlEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PrUrlEntry[] = [];
  for (const item of raw) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const url = typeof rec.url === "string" ? rec.url : "";
      if (!url) continue;
      const repo = typeof rec.repo === "string" && rec.repo ? rec.repo : url;
      out.push({ repo, url });
    }
  }
  return out;
}

// Escape a user-controlled string for Slack mrkdwn: &, <, > are the only
// control characters (Slack's own escaping rules).
function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Slack mrkdwn link. Slack escapes &, <, > inside link text.
function link(url: string, label: string): string {
  return `<${url}|${escapeMrkdwn(label)}>`;
}

// Link display text for a PR: "repo#<number>" (e.g. "example-org/example-repo
// #9999"), falling back to just the repo when no PR number is parseable from the
// URL. Matches GitHub's /pull/<n> and a trailing /<n> (e.g. GitLab MRs).
function prLabel(p: PrUrlEntry): string {
  const num = (p.url.match(/\/pull\/(\d+)/) ?? p.url.match(/\/(\d+)\/?$/))?.[1];
  return num ? `${p.repo}#${num}` : p.repo;
}

// The PR section appended to a message. Empty when there are no PRs; a single PR
// reads inline ("Here is the PR for review: <link>") with no bullet; multiple PRs
// become a bulleted list ("Here are the PRs for review:\n• …\n• …").
function prSection(prUrls: PrUrlEntry[]): string {
  if (prUrls.length === 0) return "";
  const [first] = prUrls;
  if (prUrls.length === 1 && first) {
    return `\nHere is the PR for review: ${link(first.url, prLabel(first))}`;
  }
  const list = prUrls.map((p) => `• ${link(p.url, prLabel(p))}`).join("\n");
  return `\nHere are the PRs for review:\n${list}`;
}

// The Linear-ticket link fragment shared by every message ("<url|title>", or
// the bare title when the task has no external URL).
function ticketLink(task: Task): string {
  return task.externalUrl ? link(task.externalUrl, task.title || "Linear ticket") : task.title;
}

// "*Preview:* <link>", with the page beside it when the link goes straight to
// a service and the page has notes, such as how to sign in. The access note is
// the deployer's own text and is sent as written.
function previewSection(preview: PreviewRef, accessNote: string): string {
  const page =
    preview.primary && preview.hasNotes
      ? ` (sign-in details: ${link(preview.pageUrl, "all services")})`
      : "";
  const note = accessNote ? `\n${accessNote}` : "";
  return `\n*Preview:* ${link(preview.url, "live preview")}${page}${note}`;
}

function buildMessage(
  status: TerminalStatus,
  task: Task,
  prUrls: PrUrlEntry[],
  connectNote: string,
  preview: string,
  message?: string,
): string {
  const ticket = ticketLink(task);
  // The connect-GitHub nudge rides with the PR list — it only makes sense next
  // to the PRs it couldn't assign (callers pass "" when there are no PRs).
  const prs = prSection(prUrls) + connectNote;

  switch (status) {
    case "completed":
      return `✅ *devbox completed* for ${ticket}${prs}${preview}`;
    case "partial_failure":
      return `⚠️ *devbox finished with issues* for ${ticket}${prs}${preview}`;
    case "no_action":
      return `💤 *devbox made no changes* for ${ticket}`;
    case "failed": {
      const reason = message ? `\n${message}` : "";
      return `❌ *devbox failed* for ${ticket}${reason}${prs}${preview}`;
    }
  }
}
