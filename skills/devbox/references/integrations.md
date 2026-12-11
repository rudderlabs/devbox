# Integrations

Each integration has a setup, a status and a disable command. The setups write
the config and save secrets in the keychain if the user agrees; they never
apply anything. They end by naming the command that applies the change
(`bun run up`, `bun run k8s:kind`, or `bun run k8s:install --target <file>`).
Re-running a setup is safe: it reuses what is configured.

Without `--target` the commands act on Compose (`devbox.config.json`); with
`--target <file>` on that Kubernetes deployment (`devbox.kind.json` on kind).

## The public URL

GitHub, GitLab, Linear, Jira and ClickUp deliver webhooks only to a public HTTPS URL,
the deployment's top-level `publicUrl`, shared by all of them. The setups refuse
`http://`, `localhost` and private addresses.

- Compose: a tunnel or reverse proxy to port 3000 (`ngrok http 3000`,
  `cloudflared tunnel --url http://localhost:3000`).
- kind: a tunnel to the local port of
  `bun run k8s:connect --target devbox.kind.json`.
- Kubernetes: the Ingress host (`ingress.webhooks`, else `ingress.api`).

A free tunnel gets a new URL each time it restarts, and GitHub, Linear, Jira
and ClickUp keep sending to the old one. Recommend a URL that doesn't change: a free
ngrok static domain (`ngrok http --url=<domain> 3000`) or a named Cloudflare
tunnel.
If it changed anyway, run the setup again with the new `--public-url`
([docs/public-url.md](../../../docs/public-url.md#when-it-changes)).

## GitHub App

Without it, devbox uses a personal token: commits as the user, no webhooks.
With it: commits and pull requests from the App's bot, tokens that refresh,
and `@mentions`, reviews and failed CI runs reach the task.

```bash
bun run github:setup [--target <file>] [--public-url <url>] [--org <org>]
bun run up                      # or k8s:kind / k8s:install --target <file>
bun run github:status [--target <file>]
```

- Token modes: devbox mints the tokens (default), or `--external-tokens` for
  the user's own tooling (Vault, External Secrets).
- `--app-id <id>` adopts an existing App. `--print-registration-link` for a
  machine without a browser.
- The App's private key is never prompted for: `GITHUB_APP_PRIVATE_KEY_FILE`,
  `GITHUB_APP_PRIVATE_KEY`, or the keychain.
- On kind, `devbox.kind.json` must exist first: run `bun run k8s:kind` once.

Everything: [docs/github.md](../../../docs/github.md).

## Linear

Delegate an issue to the agent, or `@mention` it, and it starts a task.

```bash
bun run linear:setup [--target <file>] [--public-url <url>]
bun run up                      # or k8s:kind / k8s:install --target <file>
bun run linear:status [--target <file>]
```

Secrets: `LINEAR_CLIENT_SECRET` and `LINEAR_WEBHOOK_SECRET`. One deployment
works with one Linear workspace. Everything:
[docs/linear.md](../../../docs/linear.md).

## GitLab

Repos under `gitlab.baseUrl` get draft merge requests; with the webhooks on,
`@<bot>` notes on those merge requests and failed pipelines reach the task.

```bash
bun run gitlab:setup [--target <file>] [--public-url <url>]
bun run up                      # or k8s:install --target <file>
bun run gitlab:status [--target <file>]
```

Secrets: `GITLAB_TOKEN` (the bot's token; `devbox-gitlab`), and the webhook
token `gitlab:setup` generates (`GITLAB_WEBHOOK_SIGNING_TOKEN`, or
`GITLAB_WEBHOOK_SECRET` below GitLab 19.1). A private CA goes in
`gitlab.caFile`; on Compose the trust lists are `gitlab.trustedGroups` and
`gitlab.trustedUsers` in devbox.config.json. One GitLab instance per
deployment. No GitHub token is needed with GitLab repos only. Everything:
[docs/gitlab.md](../../../docs/gitlab.md).

## Jira

Jira Cloud only. Assign an issue to the bot (a Jira service account) and it
starts a task; comments that `@mention` the bot are follow-ups; replies are
comments. A Jira admin creates the webhook that `jira:setup` prints. In a
terminal, setup opens the page each step needs and always prints the link:
Atlassian Administration for a new token, and the webhooks page on a first
run, whenever it asks for the webhook secret, and when the public URL
changed.

```bash
bun run jira:setup [--target <file>] [--public-url <url>] [--site <url>]
bun run up                      # or k8s:kind / k8s:install --target <file>
bun run jira:status [--target <file>]
```

- The service account's API token needs exactly the classic scopes
  `read:jira-work`, `write:jira-work` and `read:jira-user`; setup names them
  in its hint and in the token prompt. A token lasts at most a year: when it
  expires, `jira:status` shows `auth rejected`; create a new one and run
  `jira:setup` again.
- Secrets: `JIRA_API_TOKEN` and `JIRA_WEBHOOK_SECRET`. Unlike
  `linear:setup`, `jira:setup` uses them from the environment when they are
  set.
- Trust: every person with access to the site, as with Linear; never apps
  such as Automation for Jira, service-desk customer accounts or the bot.
  There are no trust lists. On a site with Jira Service Management,
  help-center users who sign in with an Atlassian account count as people:
  keep service projects out with the webhook's JQL (`project not in ("HELP")`)
  or by not giving the service account access there. Both the person who
  assigns the issue and its reporter must be people. Untrusted events are
  ignored: nothing is posted, and the log has `jira_webhook.ignored` with its
  reason.
- Projects: devbox works in every project where the service account has its
  role (Browse projects, Assignable user, Add comments, Transition work items,
  Link work items); there is no project list. To keep it out of a project,
  don't give the service account access there, or set the webhook's JQL.
  `jira:setup` and `jira:status` warn about a permission held in no project.

Everything: [docs/jira.md](../../../docs/jira.md).

## ClickUp

Add the bot (a ClickUp account that is a member of the workspace, not a
guest) to a task's assignees and it starts a task; comments that `@mention`
the bot are follow-ups; replies are comments that carry the pull request's
URL. `clickup:setup` creates or updates the webhook itself, through ClickUp's
API with the bot's token: nobody pastes anything into ClickUp.

```bash
bun run clickup:setup [--target <file>] [--public-url <url>] [--team <id>]
bun run up                      # or k8s:kind / k8s:install --target <file>
bun run clickup:status [--target <file>]
```

- The token is the bot's personal API token (`pk_…`, Settings → Apps while
  signed in as the bot). It never expires; when it is regenerated,
  `clickup:status` shows `auth rejected`: run `clickup:setup` again with the
  new one.
- Secrets: `CLICKUP_API_TOKEN` and `CLICKUP_WEBHOOK_SECRET`. ClickUp makes
  the webhook secret and setup reads it from ClickUp; the user never types
  it. A `CLICKUP_WEBHOOK_SECRET` in the environment that isn't the webhook's
  stops setup.
- Trust: the workspace's owners, admins and members, never guests, the bot
  or automations. There are no trust lists. Both whoever adds the bot and the
  task's creator must be trusted. **Automations never start work**: they act
  as ClickBot, with no record of who set them off. Private comments are
  ignored. Untrusted events are ignored: nothing is posted, and the log has
  `clickup_webhook.ignored` with its reason.
- Restart: remove the bot from the assignees, then add it again. Statuses:
  `started` defaults to `in progress`; names are per list.
- One workspace per deployment, and one deployment per bot. A new bot leaves
  the old bot's webhook behind: remove the old bot from the workspace, or
  delete its webhook with its token.

Everything: [docs/clickup.md](../../../docs/clickup.md).

## Slack

Kubernetes only: `integrations.slack` in the target file and `SLACK_BOT_TOKEN`
([docs/kubernetes/customizing.md](../../../docs/kubernetes/customizing.md#integrations)).
Updates go to `channelId`, or, with `threadAttachmentSource`, as a reply in
the Slack thread a Linear issue was created from
([Reply in the Slack thread](../../../docs/kubernetes/customizing.md#reply-in-the-slack-thread)).

## Turning one off

`bun run github:disable` / `bun run linear:disable` / `bun run jira:disable` /
`bun run clickup:disable` set `enabled: false` and keep the settings, so the setup turns it back on.
`--forget` deletes the settings and saved secrets: ask first. Apply with `up`
(or the k8s command). Open Linear, Jira and ClickUp tasks keep running with
nothing posted to them; GitHub rounds already queued run without replies.
Jira's webhook stays in Jira: the user disables it there. ClickUp's stays
too, until ClickUp suspends it after repeated failures; `clickup:setup`
reactivates it, and `clickup:disable --forget` deletes it.
