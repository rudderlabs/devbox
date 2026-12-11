// Slack settings. Pure: takes the env, so it is testable without mocking
// ../config. config.ts calls it at startup; a bad combination fails boot with
// an error that names what is missing. Each integration's own settings are in
// integrations/<name>/config.ts.
import { missingError, parseSwitch, present } from "./integrations/env";

export type SlackConfig = {
  // Bot token (xoxb-…) used to post task-completion updates.
  botToken: string;
  // Channel id (C…) the updates are posted to. "" when only threads are
  // posted to (threadAttachmentSource is then set).
  channel: string;
  // The `source` of the attachment that names the Slack thread a task's
  // ticket was created from; the update is posted as a reply there. "" is off.
  threadAttachmentSource: string;
};

// A source is a short name an app gives itself, compared exactly.
const ATTACHMENT_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

// Slack is on only with SLACK_ENABLED=true; then the token is required, and
// so is somewhere to post: the channel, the thread source, or both.
export function parseSlackConfig(env: Record<string, string | undefined>): SlackConfig | undefined {
  if (!parseSwitch(env, "SLACK_ENABLED")) return undefined;
  const botToken = present(env, "SLACK_BOT_TOKEN");
  const channel = present(env, "SLACK_CHANNEL_ID");
  const threadAttachmentSource = present(env, "SLACK_THREAD_ATTACHMENT_SOURCE");
  const missing: string[] = [];
  if (!botToken) missing.push("SLACK_BOT_TOKEN");
  if (!channel && !threadAttachmentSource) {
    missing.push("SLACK_CHANNEL_ID or SLACK_THREAD_ATTACHMENT_SOURCE");
  }
  if (!botToken || missing.length > 0) throw missingError("SLACK_ENABLED", missing);
  // Checked here, not where the attachment is read: a bad name fails startup
  // instead of matching nothing.
  if (threadAttachmentSource !== undefined && !ATTACHMENT_SOURCE.test(threadAttachmentSource)) {
    throw new Error(
      `SLACK_THREAD_ATTACHMENT_SOURCE: "${threadAttachmentSource}" is not a source name (up to 64 letters, digits, ".", "_", ":" and "-", starting with a letter or digit)`,
    );
  }
  return {
    botToken,
    channel: channel ?? "",
    threadAttachmentSource: threadAttachmentSource ?? "",
  };
}
