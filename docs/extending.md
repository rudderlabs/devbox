# Extending devbox

## Not a stable interface

devbox has one stable extension interface: [harness plugins](plugins.md), with
hooks at daemon start, around planning and implementation, before the commit,
and at the start of a follow-up round, and one that adds text to an agent's
system prompt. A hook can also run an agent of the plugin's own. In security
mode no hook runs but [`security_poc`](plugins.md#try-a-proof-of-concept),
which runs only there. Everything
else on this page is internal. It lists the places
in the code where more hooks would naturally go, and the internal interface
task sources plug into, so you know where to look if you change devbox for
your own needs. All of that can change in any commit, without notice and
without a migration path.

## The repos the agent works on

This one needs no code change. The agent reads instructions from the repos it
works on: `AGENTS.md`, `CLAUDE.md` and the Markdown files in the repository
knowledge directory (`.agents/knowledge/` by default) at the repo and configured
component roots (`harness/src/harness/deepagents/middleware/knowledge.py`). Set
`HARNESS_REPO_KNOWLEDGE_DIR` to a safe repository-relative directory such as
`.devbox/knowledge` to customize it. Absolute paths, the scope root, traversal
segments, empty values, and backslashes are rejected. A knowledge directory
may be a symlink to another directory in the same repository, for example to
share one directory between components. A symlink that leads outside the
repository, or to the repo or component root itself, is ignored and logged,
and that scope then has no knowledge. Put your conventions, build and test
commands there. Set `HARNESS_DISTILLATION_ENABLED=false` to read
existing knowledge without promoting new harness memory after code rounds.

## The harness's stages

`process_assignment` in `harness/src/harness/handlers/assignment.py` runs an
assignment's stages in order. The boundaries between them are where hooks would
go. Orientation, planning and plan review run inside one stage,
`run_planning` in `harness/src/harness/planning.py`; review and distillation
live in their own modules.

| Boundary | Code | A hook could |
|---|---|---|
| Before orientation | `setup_workspace` | prepare the workspace, add context to the task |
| After orientation | `_orientation_for_task` (`planning.py`) | change the repos and components the planners get |
| After plan review | `run_planning` (`planning.py`), after `_persist_plan_review` | act on the reviewer's verdict before revisions |
| After planning | `_run_planning_stage` | check or change `.harness/plan.json` before any code changes |
| After implementation | `_run_implementation_stage` | run extra checks on the change |
| After review | `run_self_review_loop` (`harness/src/harness/self_review.py`) | add findings, or stop the commit |
| After distillation | `run_distillation_stage` (`harness/src/harness/distillation.py`) | change the knowledge files the task writes |
| Before and after the commit | `run_commit_stage` | change the branch, the commit or the pull request, or notify someone |

Each stage saves its result under `.harness/`, and a restarted daemon reuses
it. A hook that changes a stage's result must keep that working.

Follow-up rounds run through `run_followup_round` in
`harness/src/harness/followup.py`, with one handler per inbox kind in
`harness/src/harness/handlers/`.

## The agents

- Each agent is a preset in `harness/src/harness/deepagents/agents/`.
- The agents' tools are middleware in
  `harness/src/harness/deepagents/middleware/`. A new tool would be a new
  middleware, added to the presets that need it.
- Prompt fragments are in `harness/src/harness/prompts/`. The runtime-only
  `DEVBOX_PROMPTS_DIR` points the harness at another directory inside a sandbox;
  it is not forwarded from the control plane.
- The model is built in `build_openai_model` in
  `harness/src/harness/deepagents/model.py`. Another kind of model would go
  there.

## Task sources

The API (`control-plane/src/routes/api.ts`, `control-plane/src/services/apiTask.service.ts`)
is the documented way to create tasks. Every source of tasks and follow-up
rounds, the API included, is an integration in its own folder under
`control-plane/src/integrations/`. A new source is one more folder there and
one entry in the list in `control-plane/src/integrations/index.ts`. Its
settings must also reach the control plane's process: list them in
`control-plane/.env.example`, pass them in the `control-plane` service's
`environment:` in `control-plane/docker-compose.yml`, and set them in the Helm
chart (`deploy/helm/devbox/templates/control-plane.yaml`, from a value in
`values.yaml`), or have operators set them with `extraEnv`. The harness,
though, treats a new source as not live, and sends it no progress messages,
unless `LIVE_CHANNEL_SOURCES` in `harness/src/harness/handlers/_common.py`
lists it. It also adds the PR discussion to a follow-up only for `github`
and `gitlab` rounds (`harness/src/harness/followup.py`).

- **The definition.** The folder exports an `IntegrationDefinition`
  (`control-plane/src/integrations/types.ts`). Its `name` is stored as the
  source of its tasks and rounds, and names its routes, `/webhook/<name>` and
  `/api/integrations/<name>`. `createsTasks` says whether it creates tasks;
  `parseConfig` reads its settings from the environment, or returns undefined
  when it is off; `create` builds it once at startup when it is on; and
  `disabledStatus` is its status while it is off.
- **`Core`.** `create` gets its own `TaskService`, bound to its name, and the
  logger. Through the `TaskService` it creates a task with its assignment
  round, and queues follow-up rounds. A round's kind and payload are what the
  harness reads (`InboxMessage` in `control-plane/src/types/inboxMessage.ts`).
- **The `Integration`.** `create` returns it: an optional webhook, `deliver`
  for the harness's answers, optional lifecycle hooks, and its status. The
  control plane calls it only through the registry
  (`control-plane/src/services/integrationRegistry.ts`), which skips a
  disabled integration, bounds each `deliver` and hook call with a timeout and
  an abort signal, and logs a failure. `onTaskStarted` runs before every
  fresh-provision attempt, so it must be safe to repeat.
- **Pull requests the agent opens.** The harness opens them, on GitHub or on
  GitLab, where a pull request is a merge request. The control plane has no
  code host layer of its own: what happens on a new pull request is the
  business of the integration whose host it is on. An integration says which
  URLs are its host's with `hostsPr`, and the control plane then calls its
  `onPrOpened` for each new one, with `firstTime` true
  (`IntegrationRegistry.onPrOpenedOnHost`). The GitHub integration posts a
  comment that names its bot and explains @-mentions, and assigns the pull
  request; the GitLab integration posts its note. A URL no enabled integration
  hosts gets nothing, which is every URL while that host's integration is off:
  on GitHub, without the App's webhooks, a pull request gets no comment and
  no assignee.

  The assignee is the task's person. An integration can't call another one,
  so the hook's `ctx.person()` asks the task's own integration for it (its
  `assignee()`), and GitHub assigns through that person's `githubAccount`. An
  integration whose platform links GitHub accounts returns the link as it is,
  an account id or a login, or `null` when the person hasn't linked one; one
  that can't link accounts leaves it out. An all-digit `githubAccount` is
  taken as an account id and anything else as a login. Nothing links a person
  to a GitLab account yet, so a merge request gets no assignee.

  This is the same `onPrOpened` the task's own integration gets after the
  pull request is recorded (Linear links it on the issue). There a failure
  can hold the event; for the host's integration it is only logged. The host's
  call is awaited before the control plane records the pull request on the
  task, so a restart before the record repeats it, and the comment can appear
  twice. Work the hook doesn't want the control plane to wait for goes to
  `ctx.background`: GitHub assigns the pull request that way, so the assignee
  is best-effort, and a crash while it is still running is not retried. A new
  host is an integration with `hostsPr` and `onPrOpened`.
- **Preview links.** When a task has a [preview](preview.md), the control
  plane calls `onPreviewReady` on the task's own integration and on each one
  that hosts one of the task's pull requests, with the links and with the pull
  requests that integration hosts (`IntegrationRegistry.onPreviewReady`).
  Linear attaches the links to its issue; GitHub puts them in the pull
  requests' descriptions, as a marked block built by
  `control-plane/src/integrations/previewBlock.ts`. A pull request that opens
  after the preview was reported gets the same call then. It runs in the
  background and is best-effort: a failure is logged and not tried again. An
  integration that should carry the link implements this one hook.
- **Reply targets.** Each round carries reply targets that say where the
  harness's answers go, each with a `spec` in the integration's own shape. The
  control plane stores the spec and hands it back to the `deliver` of the
  round's integration, which checks it and refuses anything else.
- **The boundary.** A file in the folder imports only its own folder, the
  shared files next to it (`types.ts`, `outbound.ts`, `http.ts`, `env.ts`), its
  API clients (kept in its own folder: `client.ts` and `token.ts` for GitHub
  and GitLab, `api.ts` for Linear), the
  experimental-flag parser, the database row types and packages: never another
  integration or the rest of the control plane.
  `control-plane/src/integrations/__tests__/boundary.test.ts` checks this.

The database and the CLI don't list the sources: `tasks.source` is text, and
the control plane checks a source against the registered integrations. The
old `task_source` enum type is still in the database, kept so pods on the
previous release keep working during an upgrade, until a later migration
drops it.

## The sandbox runtime

- The control plane creates sandboxes through OpenSandbox, in
  `control-plane/src/services/sandboxManager.service.ts`. OpenSandbox decides
  where they run. The local stack's OpenSandbox server uses Docker
  (`control-plane/infra/opensandbox.toml`).
- `SANDBOX_RUNTIME` selects how the control plane makes each task's workspace
  volume (`control-plane/src/sandboxConfig.ts`). `docker`, the default and what
  the local stack uses, copies the `devbox-repos` volume
  (`control-plane/src/clients/docker.ts`). `k8s`, which the Helm chart sets,
  creates a PersistentVolumeClaim from the newest ready repo snapshot
  (`control-plane/src/clients/k8s.ts`).
- The environment a sandbox gets is built in `buildDaemonEnv` in
  `sandboxManager.service.ts`. With `k8s` it adds `K8S_EGRESS_ENV`, which turns
  on the iron-proxy CA and git setup in the harness's `bootstrap.sh`.
- On Kubernetes, the pod around each sandbox comes from the chart's template,
  `deploy/helm/devbox/templates/sandbox.yaml`: DNS through iron-proxy, the CA
  mount, the NetworkPolicy label, no service account token, and the
  pass-through `sandbox.*` values. The control plane cannot set these per
  sandbox.

## Egress

The sandboxes reach GitHub and the LLM endpoint through iron-proxy. Its rules
come from `control-plane/infra/local/iron-proxy.template.yaml`, with the repo
and LLM rules added by `control-plane/scripts/up/ironProxy.ts`. Another host the
agent should reach with a credential would need a network alias in
`control-plane/docker-compose.yml`, an allowlist rule, and a secret rule.

On Kubernetes the rules are in the chart,
`deploy/helm/devbox/templates/iron-proxy-config.yaml`, and
`deploy/helm/devbox/tests/iron-proxy.test.ts` keeps them equal to the Compose
renderer's. No alias is needed there: sandboxes send every DNS lookup to
iron-proxy. `ironProxy.extraAllowlist` adds allowlist rules without a code
change; a secret rule still needs one.
