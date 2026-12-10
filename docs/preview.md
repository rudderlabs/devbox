# Previews

A preview is a link to what a task's sandbox serves, so a reviewer can try a
change and not only read it. The link is on the task's pull request. It keeps
working after the sandbox is removed: opening it brings the sandbox back from
the task's volume.

Previews are off by default, and devbox alone does not produce one. You need
three things:

1. **A harness plugin that starts your services** and reports them
   ([Report a preview](plugins.md#report-a-preview)). devbox does not know how
   to run your product; the plugin does.
2. **A gateway in front of the sandboxes' ports**, which you run
   ([The gateway](#the-gateway)).
3. **The settings below** on the control plane.

## How it works

1. The control plane writes a small config file into each sandbox. That is
   how the harness, and your plugin, know previews are on.
2. Your plugin starts the services and reports a manifest: their names and
   ports.
3. The control plane stores the manifest on the task and publishes the link
   ([Where the link shows](#where-the-link-shows)).
4. Someone opens `<public base URL>/preview/<task id>`. The control plane
   checks that the service answers and redirects the browser to the gateway,
   at `https://<sandbox id>-<port>.<gateway domain>`. From there on the
   traffic goes through the gateway, never through the control plane.
5. If the sandbox has been removed, the page asks the control plane to wake
   it. The sandbox is made again from the volume, the harness calls your
   plugin's [`preview_wake`](plugins.md#bring-a-preview-back) hook, and the
   page opens the service when it answers.

The published link holds the task's id, not the sandbox's, so it stays the
same each time the sandbox is made again. The gateway address changes each
time: never publish that one.

## The gateway

The control plane redirects to `https://<sandbox id>-<port>.<gateway domain>`
and expects something there to pass the request to that port of that
sandbox's pod. It can be any reverse proxy that routes by this host name.
OpenSandbox has an ingress gateway component that routes by this format.

What it needs:

- **A wildcard DNS record and certificate** for `*.<gateway domain>`.
- **A route to the sandbox pods.** The chart's network policy lets only the
  OpenSandbox server reach a sandbox, so add a policy that lets the gateway
  in ([Kubernetes](#kubernetes) has one).
- **Websockets**, if what you serve uses them, and an idle timeout long
  enough for them.

A service must listen on the pod's address, not only on `localhost`, or the
gateway cannot reach it. `harness preview-ready --wait` checks the pod's
address for that reason.

## Who can open a link

**No preview route asks for a login, and neither does the gateway.** Anyone
who can reach them can open any task's preview and can wake its sandbox. Limit
who can reach both on your network: an internal load balancer, a VPN, or an
allowlist. Do this before you turn previews on.

Two things reduce what a stray request can do, and neither replaces the
network limit:

- Only a `POST` wakes a sandbox, and it must carry the header
  `x-devbox-preview`. A link that a chat client unfurls or a crawler follows
  starts nothing, and a page on another site cannot send that header from a
  visitor's browser.
- At most `PREVIEW_MAX_CONCURRENT_RESUMES` wakes wait for a sandbox at once.

A task id is a UUID and is not a secret: it is in every published link.

So that a link does not end up where anyone can read it, the GitHub
integration puts it only in pull requests on private repositories. A pull
request on a public repository gets none.

## Settings

All are environment variables of the control plane
([configuration.md](configuration.md) has the full table).

| Setting | Default | Meaning |
|---|---|---|
| `PREVIEW_ENABLED` | `false` | `true` turns previews on. |
| `PREVIEW_GATEWAY_DOMAIN` | | Required. The gateway's wildcard domain, such as `preview.example.com`. |
| `PREVIEW_PUBLIC_BASE_URL` | | Required. The base of the published links, such as `https://devbox.example.com`, with no path: the preview pages are served at its root. It must reach the control plane's `/preview/` routes. |
| `PREVIEW_MAX_CONCURRENT_RESUMES` | `5` | How many wakes may wait for a sandbox at once. |
| `IDLE_SANDBOX_KILL_MS_PREVIEW` | `3600000` | Idle time before the sandbox of a task with a preview is removed. |
| `PREVIEW_ACCESS_NOTE` | | A line shown under the link in the Slack message, such as how to get on the VPN. |
| `HARNESS_PREVIEW_KILL_SWITCH` | | `true` turns previews off inside sandboxes, also in ones made again from a volume. |

Two more settings matter once previews are on:

- **`SANDBOX_TIMEOUT_SECONDS`** is a sandbox's own lifetime, 30 minutes by
  default, counted from when the sandbox is made. Nothing lengthens it: not
  the idle time above, and not someone looking at the preview. Raise it to at
  least the time a task runs plus the idle time, or a preview ends while the
  task still counts as idle. A preview that ended this way comes back with a
  wake, like any other.
- **`MAX_CONCURRENT_SANDBOXES`** counts a woken preview's sandbox like any
  other. A preview that is kept for an hour holds a slot for that hour.

Update the harness image together with the control plane before you turn
previews on. A harness from before previews exits when it gets a wake.

## Kubernetes

The chart has no preview values. Set the variables with `extraEnv`, and add
the two objects only you can describe with `extraManifests`: the policy that
lets your gateway reach sandbox ports, and, unless `ingress.api` already
serves `/`, an Ingress for `/preview/`.

```yaml
extraEnv:
  - { name: PREVIEW_ENABLED, value: "true" }
  - { name: PREVIEW_GATEWAY_DOMAIN, value: preview.example.com }
  - { name: PREVIEW_PUBLIC_BASE_URL, value: "https://devbox.example.com" }
  - { name: SANDBOX_TIMEOUT_SECONDS, value: "10800" }

extraManifests:
  # Lets the gateway's pods reach sandbox ports. Policies add up: this one
  # opens nothing else, and the chart's own policy stays as it is.
  - |
    apiVersion: networking.k8s.io/v1
    kind: NetworkPolicy
    metadata:
      name: devbox-sandbox-preview-gateway
      namespace: {{ include "devbox.sandboxNamespace" . }}
    spec:
      podSelector:
        matchLabels: {{- include "devbox.selectorLabels" "sandbox" | nindent 8 }}
      policyTypes: [Ingress]
      ingress:
        - from:
            - namespaceSelector:
                matchLabels: { kubernetes.io/metadata.name: my-gateway-namespace }
              podSelector:
                matchLabels: { app: my-preview-gateway }
  # The preview pages, on an internal Ingress class.
  - |
    apiVersion: networking.k8s.io/v1
    kind: Ingress
    metadata:
      name: devbox-preview
      namespace: {{ .Release.Namespace }}
    spec:
      ingressClassName: internal
      rules:
        - host: devbox.example.com
          http:
            paths:
              - path: /preview/
                pathType: Prefix
                backend:
                  service: { name: devbox-control-plane, port: { number: 3000 } }
```

The policy admits the gateway to every port of a sandbox. The control plane
only ever redirects to a port the task's manifest names, but the gateway
routes by host name and will pass a request for any port. That is one more
reason to limit who can reach it.

Previews have not been tried on Compose. Nothing in the control plane is
specific to Kubernetes, but you would have to run a gateway that reaches the
sandbox containers.

## Where the link shows

| Place | What | When |
|---|---|---|
| The API | `preview: {ready_at, url}` on the task | From the first report. |
| A GitHub pull request, on a private repository | A "Live preview" block at the end of the description | Each time the task reports, for each pull request it has; and when a pull request opens later. A description that already holds the block is left alone. |
| A Linear issue | Link attachments: the primary service and the page of all services | When the task first reports. |
| The Slack message | A "Preview" line, and your `PREVIEW_ACCESS_NOTE` under it | With the message a task ends on. |

The link goes to the service your manifest marks `primary`, or to the page
that lists every service when none is. The page also shows the manifest's
`notes`, which is where to put how to sign in.

Things to know:

- **The block in a pull request sits between two HTML comments**,
  `<!-- harness-preview:start -->` and `<!-- harness-preview:end -->`. They
  are how the block is found and replaced. If one of them is removed by hand,
  the description is left alone from then on.
- **Publishing is best-effort.** A failed call to GitHub or Linear is logged.
  The pull request block is written again with the task's next report, so a
  lost one comes back; the Linear attachments are added once. The link is
  always in the API.
- **GitLab merge requests, Jira and ClickUp do not get the link yet.**
- **The GitHub App needs `Pull requests: write`**, which
  [github.md](github.md) already asks for.

## What a link answers

| State | When | The page |
|---|---|---|
| live | The sandbox runs and the service answers | Redirects to the service, or lists the services |
| starting | The sandbox runs and the service does not answer yet | Waits, then opens it. After 30 seconds it asks the plugin to restart the service |
| waking | The sandbox was removed, or is gone, or its pod has ended | Stops what is left of the old sandbox, wakes it, waits, then opens it |
| unavailable | The task never reported a preview | "No preview yet" |
| failed | A round of the task failed, its assignment or a later one, and its sandbox is gone | "Preview not available", `410`. It is not woken: a new sandbox could run the failed round again. Assign the task again |
| expired | The task's volume is gone | "Preview expired", `410`. Known from the first wake that finds no volume |

A script that asks for a service gets JSON, not pages: `302` when live, and
`503` with `Retry-After` and the wake's path otherwise.

## If a preview does not come up

- **"No preview yet" for good.** The plugin never reported. Check that
  `ctx.preview.config` is set in the sandbox
  (`.harness/preview-config.json` exists and `HARNESS_PREVIEW_KILL_SWITCH` is
  not set), and the plugin's own log under its state directory.
- **The page waits and then says the preview did not come up.** The sandbox
  is back and the service does not answer on the pod's address. A service
  that listens on `localhost` only is the usual cause. So is a deployment
  with no plugin that handles `preview_wake`.
- **The redirect lands on a gateway error.** The gateway cannot reach the
  pod: check the network policy and the gateway's route for
  `<sandbox id>-<port>`.
- **"Many previews are starting."** The wake limit or the sandbox limit is
  reached. The page asks again by itself.

## Turning it off

Set `PREVIEW_ENABLED` to anything but `true`: the routes are no longer served,
reports are ignored, and every task has the normal idle time again. Sandboxes
made again from a volume still find their old config file and would start
their services; set `HARNESS_PREVIEW_KILL_SWITCH=true` as well to stop that.
Links that were published stay in pull requests and answer `404` until
previews are on again.
