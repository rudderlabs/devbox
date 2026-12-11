# Customizing the chart

Everything here is a chart value. With the installer, put values under
`values` in the [target file](README.md#1-configure); with GitOps, in your
values file.
The [values reference](../../deploy/helm/devbox/README.md) lists them all.

Some parts are fixed on purpose. OpenSandbox is the bundled one by default:
the sandbox pod template that sends DNS to iron-proxy, mounts its CA, sets the
NetworkPolicy label and drops the service account token lives in that
server's config. The namespaces are fixed with it, `devbox` and
`devbox-sandboxes`.

A cluster that already runs OpenSandbox cannot take the bundled one as well.
For that case `opensandbox.enabled: false` uses the existing server, in
namespaces you name. Its pod template and the namespace it shares are then
yours to secure: read
[existing-opensandbox.md](existing-opensandbox.md) before you choose it.

## External database

The bundled Postgres has no backups, high availability or automated upgrades.
In production, use your own Postgres:

```yaml
postgresql:
  enabled: false
database:
  existingSecret: devbox-database
```

The Secret holds one key, `DATABASE_URL`:

```bash
kubectl -n devbox create secret generic devbox-database \
  --from-literal=DATABASE_URL='postgres://<user>:<password>@<host>:5432/<db>'
```

The control plane migrates the schema at start
([docs/database.md](../database.md)). The database must be reachable from the
`devbox` namespace.

## Ingress

The control plane has a ClusterIP Service, `devbox-control-plane` on port
3000, and no public address by default. The chart has two optional Ingresses.
They take the same fields: `enabled`, `className`, `host`, `annotations` and
`tls`.

- `ingress.webhooks` routes `/webhook/` only, for GitHub, Linear, Jira and
  ClickUp.
- `ingress.api` routes `/`, webhooks included, for the API, the CLI and event
  streams. The API requires an API token.

The control plane caps each webhook body at 1 MiB and returns HTTP 413 before
signature verification when that limit is exceeded. Bun also enforces a 2 MiB
process-wide safety backstop; it is deliberately higher so the webhook route can
return its documented JSON error. Configure the Ingress controller or upstream
load balancer with a body limit no larger than 1 MiB so oversized requests are
rejected before consuming control-plane resources. A lower proxy limit can drop
otherwise valid provider deliveries; an omitted or higher proxy limit still
leaves the control-plane limits in effect.

Three setups:

- `api` alone: everything on one public host.
- `webhooks` alone: webhooks are public, and the API stays behind
  `bun run k8s:connect` or a port-forward.
- Both: public webhooks and a VPN-only API.

Kubernetes has no standard field for "internal": whether an Ingress is public
or VPN-only depends on the controller and load balancer behind its class. The
third setup therefore has the same shape on any controller: a class and
annotations per Ingress.

```yaml
ingress:
  webhooks:
    enabled: true
    className: public        # a class your cluster exposes to the internet
    host: hooks.example.com
    tls:
      - { hosts: [hooks.example.com], secretName: devbox-hooks-tls }
  api:
    enabled: true
    className: internal      # a class reachable only over your VPN
    host: devbox.example.com
    annotations: {}          # your controller's settings, such as the idle timeout
    tls:
      - { hosts: [devbox.example.com], secretName: devbox-tls }
```

#### Example: AWS Load Balancer Controller (ALB)

This example is specific to the
[AWS Load Balancer Controller](https://kubernetes-sigs.github.io/aws-load-balancer-controller/)
and its `alb` class. Other controllers use other annotations. Each Ingress gets
its own ALB: an internet-facing one for webhooks, and an internal one (private
addresses in the VPC, reachable over a VPN that routes to it) for the API. TLS
ends at the ALBs with ACM certificates, so `tls` stays empty and
`controlPlane.publicBaseUrl` names the https URL.

```yaml
ingress:
  webhooks:
    enabled: true
    className: alb
    host: hooks.example.com
    annotations:
      alb.ingress.kubernetes.io/scheme: internet-facing
      alb.ingress.kubernetes.io/target-type: ip          # the Service is ClusterIP
      alb.ingress.kubernetes.io/listen-ports: '[{"HTTPS":443}]'
      alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:<region>:<account>:certificate/<id>
      alb.ingress.kubernetes.io/healthcheck-path: /health
  api:
    enabled: true
    className: alb
    host: devbox.example.com
    annotations:
      alb.ingress.kubernetes.io/scheme: internal
      alb.ingress.kubernetes.io/target-type: ip
      alb.ingress.kubernetes.io/listen-ports: '[{"HTTPS":443}]'
      alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:<region>:<account>:certificate/<id>
      alb.ingress.kubernetes.io/healthcheck-path: /health
      alb.ingress.kubernetes.io/load-balancer-attributes: idle_timeout.timeout_seconds=3600   # event streams
controlPlane:
  publicBaseUrl: https://devbox.example.com
```

- Point DNS for both hosts at their ALBs, by hand or with external-dns.
- The chart prints a warning for each Ingress without `tls`. Here TLS ends at
  the ALB, so you can ignore it.

- Task links use `controlPlane.publicBaseUrl`, else the `api` Ingress URL. They
  never use the `webhooks` URL, so with a VPN-only API the links need the VPN.
  This is intended.
- Without `tls`, the chart installs and prints a warning per Ingress: terminate
  TLS in front of the Ingress, at the load balancer or the controller.
- Raise the controller's idle timeout for event streams
  ([Troubleshooting](README.md#troubleshooting)).

When TLS is terminated in front of the Ingress (a load balancer certificate),
`tls` stays empty. Set `controlPlane.publicBaseUrl: https://<api host>`. The
chart, its notes and the installer's CLI profile then use that https URL.

With the installer, the CLI profile uses the `api` Ingress URL when there is
one (`https://<host>`, or `http://` without `tls`). The install machine must
reach that URL, so be on the VPN. Without an `api` Ingress, the profile stays on
`http://localhost:<port>` for `k8s:connect`.

With GitOps and no `api` Ingress, create a token and a localhost profile
yourself, and reach the API through a port-forward:

```bash
kubectl -n devbox exec deploy/devbox-control-plane -- bun run api-token create <name>
bun run devbox profile add my-cluster --url http://localhost:3000 --token <token> --use
kubectl -n devbox port-forward svc/devbox-control-plane 3000:3000
```

### Gateway API

The chart has no Gateway API template. Add an `HTTPRoute` through
`extraManifests`:

```yaml
extraManifests:
  - apiVersion: gateway.networking.k8s.io/v1
    kind: HTTPRoute
    metadata:
      name: devbox-control-plane
      namespace: "{{ .Release.Namespace }}"
    spec:
      parentRefs: [{ name: <gateway>, namespace: <gateway-namespace> }]
      hostnames: [devbox.example.com]
      rules:
        - matches: [{ path: { type: PathPrefix, value: / } }]
          backendRefs: [{ name: devbox-control-plane, port: 3000 }]
controlPlane:
  publicBaseUrl: https://devbox.example.com
```

`controlPlane.publicBaseUrl` must be a host that routes `/api`, since task
links point there.

## Sandbox pods

These values go into the sandbox pod template as they are:

| Value | Pod field |
|---|---|
| `sandbox.runtimeClassName` | `runtimeClassName`, for example Kata Containers or gVisor |
| `sandbox.tolerations` | `tolerations` |
| `sandbox.nodeSelector` | `nodeSelector` |
| `sandbox.imagePullSecrets` | `imagePullSecrets`, Secrets in `devbox-sandboxes` |
| `sandbox.extraVolumes` | `volumes` |
| `sandbox.extraVolumeMounts` | the sandbox container's `volumeMounts` |
| `sandbox.privileged` | the sandbox container's `securityContext.privileged`, when `true`. Needs `sandbox.runtimeClassName` ([Docker in sandboxes](#docker-in-sandboxes)) |

`sandbox.extraEnv` adds environment variables to every sandbox:

```yaml
sandbox:
  extraEnv:
    HARNESS_PLUGIN_ACME_CHECKS_MODE: fast
    CACHE_URL: "redis://127.0.0.1:6379"
```

- It is for the settings of a harness image of your own: a harness plugin's
  settings, or what a bootstrap step reads
  ([Extending the harness image](harness-image.md#run-your-own-steps-when-a-sandbox-starts)).
- Each value is a string. Quote numbers and booleans.
- **Never put a secret here.** A sandbox holds no real credentials, and the
  agent can read its whole environment.
- The control plane refuses, at startup, a name it sets itself or relies on:
  `WORKSPACE`, the commit identity, the trust lists, the iron-proxy settings
  and the daemon's own paths. It also refuses a harness setting it forwards,
  such as `HARNESS_MODEL`. Set those with the chart's own keys, such as
  `llm.model`, or with the top-level `extraEnv`, which sets the control
  plane's own variables ([Extra environment](#extra-environment)).
- It also refuses the tokens git sends from a sandbox (`GITHUB_TOKEN`,
  `GITHUB_PROXY_TOKEN`, `GITLAB_TOKEN`, `GITLAB_PROXY_TOKEN`) and every name
  that starts with `DEVBOX_`. A token set here would be a live credential in
  the sandbox. The `DEVBOX_` names are the harness's own paths, such as where
  it looks for start-up steps.
- A `$` in a value reaches the sandbox as you wrote it. The chart escapes it,
  so Kubernetes does not replace `$(NAME)` in a value with one of the control
  plane's own variables.
- It does not go into the pod template. The control plane sends it with each
  sandbox it creates (`SANDBOX_EXTRA_ENV`), so a change restarts the control
  plane and applies to the sandboxes created after that.

`sandbox.cpu`, `sandbox.memory` and `sandbox.maxConcurrent` size the sandboxes
and limit how many run at once; their formats, defaults and concurrency behavior
are described in [Sandbox configuration](../configuration.md#sandbox).
`workspace.size` sizes each task's volume.

The OpenSandbox server reads the template only at start. The installer
restarts it when the template changes; with GitOps, restart it yourself
([README.md](README.md#changing-sandbox-values)).

## Extra environment

`extraEnv` adds env entries to the control plane:

```yaml
extraEnv:
  - { name: HARNESS_REVIEW_MAX_ITERATIONS, value: "3" }
  - { name: HARNESS_TRUSTED_BOT_IDS, value: "12345678" }
```

Only `HARNESS_*` names in the explicit forwarding contract reach sandboxes
([configuration.md](../configuration.md#what-reaches-the-sandbox)); the prefix
alone is not enough. Never put a real secret in a forwarded name or fill one
from a Secret.

Configure model and reasoning effort normally with the chart's `llm.model`,
`llm.reasoningEffort` and `llm.stages` keys, not `extraEnv`. The chart derives
the corresponding global and stage `HARNESS_*` entries. An `extraEnv` entry with
one of those names replaces the entry the chart would derive, so the container
gets the variable once. The chart does not validate an `extraEnv` value; the
harness checks it only when that stage runs. For each variable the order is
`extraEnv`, then `llm.stages.<stage>` or `llm.reasoningEffort` / `llm.model`,
then the code default.

The integrations and the org/user trust lists have their own values
([below](#integrations)). Don't also set their variables in `extraEnv`: for
`GITHUB_TRUSTED_ORGS` and `GITHUB_TRUSTED_USERS` that gives the control plane
the variable twice. `HARNESS_TRUSTED_BOT_IDS` is different: it has no chart
value, so `extraEnv` is its supported Kubernetes configuration path. There is
no supported Compose path for trusted bot IDs.

## Extra manifests

`extraManifests` is a list of manifests, as objects or strings. Each is
rendered with Helm's `tpl`, so `{{ .Release.Namespace }}` and other template
expressions work. Use it for resources the chart has no template for: an
`HTTPRoute`, `ExternalSecret`s, a StorageClass, Cilium policies.

## Integrations

Each integration has a switch, `enabled`, and its settings as chart values.
Only `enabled: true` turns one on: its secrets alone, in a Secret or in your
shell, never do. With the installer, set them in the target file's top-level
`integrations` block, which the installer copies into these values (`values`
refuses `integrations`); `bun run linear:setup` writes the Linear part and
`bun run jira:setup` the Jira part and `bun run clickup:setup` the ClickUp
part. With GitOps, set the values directly, and
keep the target file's `integrations` block in step with them: `bun run k8s:check` reads which integrations are
enabled from that block ([Check the Secrets](README.md#check-the-secrets)).

| Value | Meaning |
|---|---|
| `integrations.linear.enabled` | Turns Linear on. See [docs/linear.md](../linear.md). |
| `integrations.linear.clientId` | The Linear app's client ID. Required when enabled. |
| `integrations.slack.enabled` | Turns on Slack notifications when a task finishes. |
| `integrations.slack.channelId` | The Slack channel ID the updates are posted to. Required when enabled, unless `threadAttachmentSource` is set. |
| `integrations.slack.threadAttachmentSource` | Posts a Linear task's update as a reply in the Slack thread its issue was created from, instead of in the channel. See [Reply in the Slack thread](#reply-in-the-slack-thread). Empty: off. |
| `integrations.githubApp.enabled` | Turns on the GitHub App: webhooks at `/webhook/github` (`@<botLogin>` mentions, reviews and failed CI runs reach the agent) and, with `tokens: devbox`, the token minter. See [docs/github.md](../github.md). |
| `integrations.githubApp.appId`, `integrations.githubApp.installationId`, `integrations.githubApp.botUserId` | The App's ID, its installation's ID and the bot's numeric GitHub user ID. Required when enabled. |
| `integrations.githubApp.botLogin` | The App's slug. The installer copies it from `slug` in the target file's block. Required when enabled. |
| `integrations.githubApp.tokens` | `devbox`: the minter keeps the Secret `devbox-github` fresh with the App's private key. `external`: your tooling keeps `secrets.github.existingSecret` fresh. Required when enabled. |
| `integrations.githubApp.tokenScope` | `repos` (default) narrows each token to the repos in `repos`; `installation` covers every repo the App is installed on. |
| `integrations.githubApp.ciResults` | Default `true`: failed CI runs on the agent's pull requests reach the agent. |
| `secrets.githubApp.existingSecret` | Your own Secret for the App's private key (key `private-key`), instead of `devbox-github-app` ([secrets.md](secrets.md#the-github-app-key-and-the-minter)). |
| `github.trustedOrgs`, `github.trustedUsers` | Lists of GitHub orgs and logins whose pull request discussion the agent reads ([trust settings](../configuration.md#trust-settings)). One is required with the GitHub App enabled; they apply without it too. |
| `integrations.gitlab.enabled` | Turns on GitLab webhooks at `/webhook/gitlab`: `@<botUsername>` notes and failed pipelines on the agent's merge requests reach the agent. Needs `gitlab.baseUrl`. See [docs/gitlab.md](../gitlab.md). |
| `integrations.gitlab.botUsername`, `integrations.gitlab.botUserId` | The username and numeric id of the GitLab token's user. Required when enabled. |
| `integrations.gitlab.ciResults` | Default `true`: failed pipelines on the agent's merge requests reach the agent. |
| `gitlab.trustedGroups`, `gitlab.trustedUsers` | GitLab groups (`group` or `group/subgroup`) and usernames who may drive devbox and whose merge request notes the agent reads. One is required with `integrations.gitlab` enabled. |
| `integrations.jira.enabled` | Turns Jira on: webhooks at `/webhook/jira`. See [docs/jira.md](../jira.md). |
| `integrations.jira.siteUrl`, `integrations.jira.cloudId` | The site's `https` origin and its cloud ID. Required when enabled. |
| `integrations.jira.botEmail`, `integrations.jira.botAccountId`, `integrations.jira.botName` | The service account's email, account ID and display name. Required when enabled. |
| `integrations.jira.statuses.started`, `.done`, `.failed` | The statuses devbox moves an issue to. Empty: no move ([docs/jira.md](../jira.md#statuses)). |
| `integrations.jira.allowRestrictedIssues` | Default `false`. `true` acts on issues with a security level too. |
| `integrations.clickup.enabled` | Turns ClickUp on: webhooks at `/webhook/clickup`. See [docs/clickup.md](../clickup.md). |
| `integrations.clickup.teamId` | The workspace's id, a quoted string of digits. Required when enabled. |
| `integrations.clickup.botUserId`, `integrations.clickup.botName` | The bot's numeric user ID and its username. Required when enabled. |
| `integrations.clickup.statuses.started`, `.done`, `.failed` | The statuses devbox moves a task to. Empty: no move ([docs/clickup.md](../clickup.md#statuses)). |

For example, in a target file:

```json
{ "context": "my-eks",
  "values": { "github": { "trustedOrgs": ["example-org"] } },
  "integrations": {
    "linear": { "enabled": true, "clientId": "…" },
    "slack": { "enabled": true, "channelId": "C0123456789" },
    "githubApp": { "enabled": true, "appId": 123456, "slug": "example-devbox",
                   "installationId": 7890123, "botUserId": 1234567,
                   "tokens": "devbox", "tokenScope": "repos", "ciResults": true },
    "jira": { "enabled": true, "siteUrl": "https://example.atlassian.net", "cloudId": "…",
              "botEmail": "…", "botAccountId": "…", "botName": "devbox",
              "statuses": { "started": "In Progress" } },
    "clickup": { "enabled": true, "teamId": "1234567890", "botUserId": 12345678,
                 "botName": "devbox", "statuses": { "started": "in progress" } } } }
```

`bun run github:setup --target <file>` writes the `githubApp` block, and the
trust list when none is set ([docs/github.md](../github.md)). The installer
copies the block into the chart values, with `slug` as `botLogin`. `org` and
`pending`, which setup also writes, are not chart values.
`bun run jira:setup --target <file>` writes the `jira` block, which the
installer copies as it is, and `bun run clickup:setup --target <file>` the
`clickup` block, likewise. `publicUrl` stays in the target file, and Linear,
GitHub, Jira and ClickUp share it.

The chart refuses to render an enabled integration with a required setting
missing, for example `integrations.linear.enabled is true:
integrations.linear.clientId is required`, so a GitOps sync fails instead of
the control plane. For the GitHub App it also refuses:

- no trust list: `github.trustedOrgs or github.trustedUsers is required`;
- external tokens without your own token Secret:
  `tokens: external needs secrets.github.existingSecret: the Secret your tooling keeps fresh`;
- devbox tokens with one:
  `tokens: devbox writes the token Secret itself: remove secrets.github.existingSecret, or use tokens: external`;
- `tokenScope: repos` with no `repos`:
  `tokenScope: repos needs at least one entry in repos (or use tokenScope: installation)`.

Each message starts with `integrations.githubApp.enabled is true: `. GitLab's
start with `integrations.gitlab.enabled is true: ` and name the missing
`gitlab.baseUrl`, bot setting or trust list.
For Jira it refuses an enabled block without `siteUrl`, `cloudId`, `botEmail`,
`botAccountId` or `botName`, and for ClickUp one without `teamId`,
`botUserId` or `botName`.

- **The secrets** go in the Secret `devbox-integrations`, or your own with
  `secrets.integrations.existingSecret`, under their env names:
  `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET`, `SLACK_BOT_TOKEN`,
  `GITHUB_WEBHOOK_SECRET`, `JIRA_API_TOKEN`, `JIRA_WEBHOOK_SECRET`,
  `CLICKUP_API_TOKEN`, `CLICKUP_WEBHOOK_SECRET`
  ([secrets.md](secrets.md)). The installer writes only those of the enabled
  integrations.
- **Webhooks** need a public route to `/webhook/`: the `webhooks` or `api`
  Ingress, or an `HTTPRoute`.
- **Egress.** With an egress policy on the control plane, allow
  `api.linear.app` for Linear, `api.atlassian.com` for Jira,
  `api.clickup.com` for ClickUp and `slack.com` for Slack. The GitHub App's minter has its own NetworkPolicy: DNS, port 443
  and the Kubernetes API.
- **Slack is Kubernetes-only** for now; the local stack refuses it. Linear,
  Jira, ClickUp and the GitHub App run on both.

**Restarting the control plane.** It reads the integrations Secret as env at
start, so a changed Secret takes effect only after a restart. `k8s:install`
prints the command when it changed `devbox-integrations` without Helm rolling
the control plane. With your own Secret or with GitOps, restart it yourself
after you change the Secret:

```bash
kubectl --context <context> -n devbox rollout restart deploy/devbox-control-plane
bun run k8s:check --target devbox.k8s.json
```

**Upgrading.** Integrations used to turn on when their variables were set,
with their settings in `extraEnv`. Now a variable or a Secret key does nothing
on its own: move the settings to these values and set `enabled: true`.

### Reply in the Slack thread

By default every update goes to `integrations.slack.channelId`. If a Slack app
of yours creates the Linear issues, devbox can instead reply in the Slack
thread an issue was created from. Your app has to record that thread on the
issue, as an attachment whose `metadata` is:

```json
{ "source": "my-slack-app", "channel": "C0123456789", "threadTs": "1700000000.000100" }
```

`source` is a name you choose, `channel` the Slack channel ID and `threadTs`
the `ts` of the message that starts the thread, both strings. Then set the
same name:

```json
"slack": { "enabled": true, "channelId": "C0123456789", "threadAttachmentSource": "my-slack-app" }
```

- The name is matched exactly, and is up to 64 letters, digits, `.`, `_`, `:`
  and `-`. Only an attachment with that `source` is read: other attachments,
  such as the Slack links Linear's own Slack integration adds, never are.
- `channel` must be the ID of a public or private channel: `C` or `G`, then 8
  to 20 capital letters and digits. A direct message's or a user's ID (`D…`,
  `U…`, `W…`) and a channel's name are not accepted. `threadTs` must be
  digits, a dot and digits, as Slack writes a message's `ts`. An attachment
  with any other value is passed over, as if it were not there.
- Every attachment on the issue is read, up to 1,000. On an issue with more,
  where those read name no thread, the control plane logs
  `slackThread hook failed` and treats the task as one without a thread.
- A task whose issue has such an attachment gets its update in that thread
  only, not in the channel too.
- A task whose issue has none, or whose issue can't be read at that moment,
  gets its update in `channelId`. You may leave `channelId` out: those tasks
  then get no update.
- The bot of `SLACK_BOT_TOKEN` must be able to post in the thread's channel
  (a member of it, or with the `chat:write.public` scope for public
  channels). When Slack refuses the reply, as it does when the thread was
  deleted, its channel is archived or the bot can't post there, the control
  plane logs `slack thread reply refused` and posts the update in `channelId`
  instead. With no `channelId`, and after any other failure to post, the
  failure is logged and the update isn't sent.
- Anyone who can add an attachment to an issue in your Linear workspace can
  write that metadata, and so choose which thread that issue's update goes
  to, among the public and private channels the bot can post in.

## A production example

[examples/production-values.yaml](examples/production-values.yaml) is a values
file for a production-style install:

- sandboxes in Kata Containers VMs (`sandbox.runtimeClassName`), on their own
  nodes;
- Cilium FQDN egress policies, through `extraManifests`, that let iron-proxy
  reach only GitHub and the LLM host, and the control plane only what it uses;
- External Secrets for every Secret;
- an external database;
- a StorageClass tuned for snapshot restores (on EBS, restored volumes load
  lazily; see [eks.md](eks.md#notes));
- two replicas of the control plane and iron-proxy, each with a
  PodDisruptionBudget.

Replace every `<…>` and adjust it to your cluster before you use it.

## Docker in sandboxes

devbox does not set this up for you: the harness image has no Docker, and
devbox's own tests do not run Docker in a sandbox. The chart and the image
give you the parts to build it:

- **A runtime class**, `sandbox.runtimeClassName`: a VM-grade runtime such as
  Kata Containers, or Sysbox.
- **With a VM-grade runtime, a privileged sandbox container**,
  `sandbox.privileged: true`. The chart refuses it without a runtime class,
  because on plain runc a privileged sandbox is root on the node. It checks
  only that a class is named, not what the class is: a class that runs runc,
  crun or another runtime sharing the node's kernel passes the check and is
  just as unsafe, so the install notes repeat the warning. Your
  cluster's Pod Security settings must also allow privileged pods in
  `devbox-sandboxes`.
  - On Kata Containers, a privileged container is given the host's devices
    unless the runtime's containerd configuration sets
    `privileged_without_host_devices = true`. `kata-deploy` sets it; check a
    node if Kata was installed another way.
  - With Sysbox, leave `sandbox.privileged` off. Sysbox runs Docker in an
    unprivileged container and does not support privileged pods.
- **A harness image with `dockerd`**, and a bootstrap step that starts it
  ([Extending the harness image](harness-image.md#run-your-own-steps-when-a-sandbox-starts)).

```yaml
sandbox:
  runtimeClassName: kata
  privileged: true
images:
  harness: <registry>/devbox-harness-docker
```

What stays the same: the sandbox's network rules. `dockerd` and the containers
it runs reach only what iron-proxy allows.

- An image registry they pull from needs an entry in
  `ironProxy.extraAllowlist`.
- iron-proxy adds credentials only for GitHub, GitLab and the LLM, so pulls
  from a private registry are not covered.
- A container does not trust the iron-proxy CA unless you add it to the
  container, so HTTPS from inside one fails until you do.

`sandbox.runtimeClassName` is useful on its own, for Kata Containers or
gVisor.
