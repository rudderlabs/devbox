# Harness plugins

A plugin adds your own Python code to the harness. You install it into an image
built on top of the harness image; the harness finds it when its daemon starts
in a sandbox and calls it at fixed points, called hooks.

Plugins are the supported way to extend the harness. `harness.plugins` is the
only part of the harness with a stable interface; the rest can change in any
release ([Extending devbox](extending.md)).

There are ten hooks: one when the daemon starts, four around the planning
and implementation stages of an assignment, one just before the change is
committed, one at the start of each follow-up round (a comment, a review or a
CI result), one that brings a preview back, one that adds text to an agent's
system prompt, and one that tries a proof of concept in security mode. Inside
a hook, a plugin can [run an agent of its own](#run-an-agent-of-your-own).

## Write a plugin

A plugin is a Python package with a class that extends `Plugin`:

```python
from harness.plugins import Plugin, PluginContext, hook


class Hello(Plugin):
    name = "example.hello"
    requires_api = 1

    @hook("daemon_start")
    def greet(self, ctx: PluginContext) -> None:
        greeting = ctx.settings.get("greeting", "hello")
        ctx.log.info("%s from the example plugin", greeting)
```

Its `pyproject.toml` names the class in the `devbox.plugins` entry point group:

```toml
[project.entry-points."devbox.plugins"]
"example.hello" = "devbox_hello_plugin:Hello"
```

- `name` is the plugin's name, written `<namespace>.<name>`. The namespace
  says whose plugin it is: use your organization or project, so your `warmup`
  and someone else's can be installed side by side. Each part is lowercase
  letters, digits and underscores, starting with a letter. The name must equal
  the entry point name, which TOML needs in quotes because of the dot.
- Two loaded plugins must not share settings. A setting's variable name has
  an underscore where the plugin name has its dot, so with `acme.foo` loaded,
  `acme.foo_bar` is not, because `acme.foo` would read its settings.
- `requires_api` is the plugin API version the plugin was written for. This
  harness supports version 1.
- The harness creates the class once per daemon process, with no arguments.
  It imports and creates a plugin on a thread of its own, so a plugin must
  not install signal handlers when it loads.
- A hook is a plain method marked with `@hook`, one per hook name. An `async`
  method or a generator is rejected when the plugin loads, because calling
  one would run none of its body.

[harness/examples/plugins/hello](../harness/examples/plugins/hello) is this
plugin as a complete package.

## Hooks

| Hook | Arguments | Budget | When |
|---|---|---|---|
| `daemon_start` | `ctx` | 10 seconds | Once per daemon process, after the harness has set itself up and before it reads its first inbox file. A sandbox recreated from its volume starts a new daemon, so the hook runs again there. |
| `before_planning` | `ctx`, `task` | 5 minutes | Each time the daemon is about to plan an assignment, before orientation ([below](#prepare-before-planning)). A restart before the plan is written runs it again. It does not run once the plan is written. |
| `after_planning` | `ctx`, `plan` | 5 minutes | Once per assignment, after the plan is written. |
| `before_implementation` | `ctx`, `plan` | 30 seconds | Each time the daemon is about to run or resume an assignment's implementation. A restart in the middle of implementation runs it again. It does not run once the implementation is complete. |
| `after_implementation` | `ctx`, `plan`, `implementation` | 30 minutes | Once per assignment, after every repository's implementation is complete. Before the review, except after a failed first try ([Restarts](#restarts)). |
| `before_commit` | `ctx`, `plan`, `implementation` | 30 minutes | Once per assignment, after the review and distillation, just before the change is committed ([below](#check-the-change-that-is-committed)), except after a failed first try ([Restarts](#restarts)). It does not run when no repository has a change to commit. |
| `followup_start` | `ctx`, `kind` | 30 seconds | Each time the daemon is about to run or resume a follow-up round, before its agent runs. `kind` is the round's inbox kind: `comment`, `review` or `ci_result`. It does not run for a round whose agent has already finished. |
| `preview_wake` | `ctx`, `mode`, `target_service` | 30 seconds | Each time someone opens the task's preview link while its services are not running ([below](#bring-a-preview-back)). No agent runs. |
| `prompt_fragments` | `ctx`, `stage` | 10 seconds | Each time the daemon is about to start the agents of a stage. Returns text for their system prompt ([below](#add-text-to-an-agents-system-prompt)). |
| `security_poc` | `ctx`, `phase`, `task`, `repos` | 60 minutes | Experimental. In security mode only, before the implementation and again before the commit ([below](#try-a-proof-of-concept)). Tries the ticket's proof of concept on the repositories and returns `exploited` or `refused`. It fails closed: anything else is a failure. |

Every hook follows the same rules, except that `security_poc`
[fails closed and has a budget that includes its agents' time](#try-a-proof-of-concept):

- **A plugin cannot fail a task or stop the daemon.** A hook that raises is
  logged, and the next plugin runs. A hook that calls `sys.exit()` is treated
  the same way.
- **A hook has a time budget.** When it is used up, the harness logs that and
  moves on, and drops whatever the hook returns later. The hook is not
  stopped: it keeps running on its own thread, and what it does there still
  happens. A `ctx.say` it calls later is posted, and a file it writes later
  is written, after the task has moved on to a later stage. Start long work
  that needs no answer with `ctx.spawn` and return. The time a hook spends
  waiting for an agent it runs with `ctx.run_agent` is not counted
  ([below](#an-agents-time-and-the-hooks-budget)).
- **A budget is not a promise of that much time.** The sandbox has a lifetime
  of its own, set on the control plane with `SANDBOX_TIMEOUT_SECONDS` and 30
  minutes by default, and planning and implementation have used part of it
  by the time `after_implementation` runs, and the review more of it by the
  time `before_commit` runs. A hook that needs most of its budget needs a
  longer sandbox lifetime.
- **Plugins run one after another**, in `HARNESS_PLUGINS` order, or by name
  when it is unset.
- **No hook but `security_poc` runs for a task in security mode**
  ([`HARNESS_EXP_SECURITY`](configuration.md#settings-for-the-agent)), not
  even `daemon_start`. Plugins are still loaded. An opened preview link does
  not bring the preview back.

In a follow-up round the agent makes its change, commits and pushes within one
session, so there is no hook between the change and the push. `before_commit`
runs for an assignment only.

### What a stage hook gets

`task` is the task's text as the agents get it: its title and, after a blank
line, its description when it has one.

`plan` and `implementation` are the contents of `.harness/plan.json` and
`.harness/implementation.json`, as dictionaries. Each plugin gets its own
copy, so changing one changes nothing. Only the `extensions` key (below) is
part of the plugin interface. The other keys are the harness's own and can
change.

### What a stage hook may return

Three hooks may return a result:

| Hook | Data | Pull request sections |
|---|---|---|
| `after_planning` | yes | no |
| `after_implementation` | yes | yes |
| `before_commit` | no | yes |

For example:

```python
from harness.plugins import HookResult, Plugin, PrSection, hook


class Checks(Plugin):
    name = "acme.checks"
    requires_api = 1

    @hook("after_planning")
    def choose(self, ctx, plan):
        return {"suites": ["unit"]}

    @hook("after_implementation")
    def report(self, ctx, plan, implementation):
        suites = plan["extensions"]["acme.checks"]["suites"]
        return HookResult(
            data={"passed": True},
            pr_sections=[
                PrSection(repo=repo["name"], title="Checks", body=f"Ran {suites}.")
                for repo in implementation["repos"]
            ],
        )
```

- **Data** is a JSON mapping. The harness stores it under
  `extensions["<namespace>.<name>"]` in the stage's file, where later hooks of any
  plugin read it. Returning a mapping is the same as `HookResult(data=...)`.
- **A pull request section** has a repository name, a title and a Markdown
  body. The harness appends it to that repository's pull request body as
  `## <title>`. A section for a repository the implementation does not have
  is logged and dropped.
- Returning `None` adds nothing.
- **A hook may change files**, itself or through an agent it runs. After
  `after_implementation` the harness reads each repository's changed files
  from git again. The review then covers what the hook changed, also in a
  repository the implementation had left as it was. Without that, such a
  change would be committed unreviewed.

A result the hook may not return (data that is not JSON, a section with an
empty title, data from `before_commit`) is logged and dropped as a whole. The harness reads the result
on the hook's own thread and within its budget, so a mapping or a sequence
type of your own is read there. `NaN` and the infinities are
not JSON, so data that holds one is dropped too.

If the harness cannot keep the plugins' results, for example because the
stage's file cannot be written again, it logs that and the task goes on with
the stage's file as it was before the hooks ran.

### Prepare before planning

`before_planning` runs before anything has read the task: before
orientation, and before the harness asks your plugin for the `orientation`
and `planning` prompt text. Use it to get ready what those agents should
read, and tell them where it is with `prompt_fragments`.

```python
import re

from harness.plugins import Plugin, PluginContext, hook

DOC_LINK = re.compile(r"https://docs\.example\.com/\S+")


class Docs(Plugin):
    name = "acme.docs"
    requires_api = 1

    def _dir(self, ctx: PluginContext):
        # An inbox id comes from the task's source: keep only what is safe
        # in a file name.
        return ctx.state_dir / "docs" / re.sub(r"[^A-Za-z0-9_.-]", "_", ctx.task.inbox_id)

    @hook("before_planning")
    def fetch(self, ctx: PluginContext, task: str) -> None:
        target = self._dir(ctx)
        target.mkdir(parents=True, exist_ok=True)
        for number, link in enumerate(DOC_LINK.findall(task)):
            save_document(link, target / f"{number}.md")  # your own code

    @hook("prompt_fragments")
    def where(self, ctx: PluginContext, stage: str) -> str | None:
        if stage in ("orientation", "planning") and any(self._dir(ctx).glob("*.md")):
            return f"The documents the task links to are in `{self._dir(ctx)}`."
        return None
```

- It returns nothing. What it prepares, it keeps under `ctx.state_dir`,
  keyed by `ctx.task.inbox_id`, where your other hooks find it.
- No plan exists yet, and the hook cannot change the task's text or choose
  the repositories. It adds to what the agents can read.
- A restart before the plan is written plans again from the start, and
  calls the hook again. Make it safe to repeat.
- Planning waits for it, for up to its budget. The person following the task
  sees nothing in that time unless the hook calls `ctx.say`.
- A sandbox reaches other hosts only through iron-proxy, so a host the hook
  fetches from has to be allowed there.
- Do not leave files in a repository's checkout: the commit takes everything
  in the working tree.
- It cannot stop planning. A hook that raises or runs out of budget is
  logged, and the task is planned without what it would have prepared.

### Check the change that is committed

`after_implementation` runs before the harness's own review, and the review
may change the code. What that hook put in the pull request body then
describes code that is no longer what gets committed. `before_commit` runs
after the review and distillation, when the working tree of each repository
is what the commit will hold.

```python
@hook("before_commit")
def recheck(self, ctx, plan, implementation):
    return HookResult(
        pr_sections=[
            PrSection(repo=repo["name"], title="Checks after review", body="Passed.")
            for repo in implementation["repos"]
        ]
    )
```

- `implementation` is the implementation after the review, with the pull
  request bodies as they stand, sections from `after_implementation`
  included.
- Its sections are appended after the ones already there. Nothing is
  replaced: to say that an earlier section no longer holds, say it in the new
  one.
- A section whose title and text are already in the body is not added a
  second time. That is what makes a restart safe, and it also means a section
  equal to one from `after_implementation` adds nothing. Give the later one a
  title of its own.
- Do not leave files in a repository's checkout. The commit takes everything
  in the working tree, and that includes what a hook still running past its
  budget writes while the commit is made.
- The same holds for a thread the hook starts and returns without: what it
  writes after the hook is over can still be committed. An agent the hook
  runs with `ctx.run_agent` is different. The commit waits for it, and no
  agent can start once the hook call is over
  ([An agent's time and the hook's budget](#an-agents-time-and-the-hooks-budget)).
- The review is over, so a change the hook or its agent makes to the code is
  committed without one. Have an agent check and not edit, and compare the
  working tree before and after if you need to be sure.
- It does not run when no repository has a change to commit, the knowledge
  files that distillation writes aside. There is nothing to check then.
- It may not return data. No later hook is given the implementation, so
  nothing would read it. Keep what you need under `ctx.state_dir`.
- It cannot stop the commit. A hook that raises or runs out of budget is
  logged, and the change is committed without its sections.
- The commit waits for it: for up to its budget for the hook's own code, and
  for as long as an agent it runs with `ctx.run_agent` takes, since an
  agent's time does not count against the budget
  ([An agent's time and the hook's budget](#an-agents-time-and-the-hooks-budget)).
  What bounds the agent is the sandbox's lifetime, and the stages before the
  commit have already used part of it. The person following the task sees
  nothing in that time unless the hook calls `ctx.say`.
- An agent here does not continue the one from `after_implementation`, even
  under the same `name` with `resume=True`. The hook is part of what a
  conversation is found by, so this hook's agent starts its own and is sent
  its own prompt ([An agent and a restart](#an-agent-and-a-restart)).
- It runs when review is off (`HARNESS_REVIEW_ENABLED=false`), and when the
  commit itself is skipped for a dry run (`HARNESS_SKIP_COMMIT=true`).
- It is told nothing about what the review changed. To skip work when the
  review changed nothing, record the state you checked in
  `after_implementation`, under `ctx.state_dir`, and compare.

### Add text to an agent's system prompt

`prompt_fragments` tells an agent something the harness cannot know: a command
your image adds, a service your plugin has started, a rule of your
organization.

```python
@hook("prompt_fragments")
def instructions(self, ctx: PluginContext, stage: str) -> str | None:
    if stage == "implementation":
        return "Run `stack status` before you test against the local stack."
    return None
```

`stage` names the agents that get the text:

| `stage` | Agents |
|---|---|
| `orientation` | The orientation agent, which reads the workspace and finds the repositories and components the task needs. |
| `planning` | The planning agent of each repository. |
| `implementation` | The implementation agent of each repository. |
| `review_fix` | The agent that fixes what the harness's own review of the change found, one per repository. |
| `comment`, `review`, `ci_result` | The agent of that follow-up round. `review` is a person's review of the pull request. |

Plan review, the review's own agents that read the change, and distillation
take no plugin text.

- Return a string, a list of strings, or `None` for no text.
- The harness adds the text to the system prompt in a block that names your
  plugin: `<plugin_instructions plugin="<namespace>.<name>">`. It comes after the stage's
  own instructions, but it is not always the last thing in the prompt.
- One plugin may add up to 8,000 characters per stage. Longer text is logged
  and dropped whole.
- Leading spaces in the text are kept, so an indented code block stays
  one. Blank lines around it and space at its end are removed.
- Text that holds the block's own closing tag, `</plugin_instructions>`, is
  kept, with that tag written as `&lt;/plugin_instructions>` so it does not end
  the block. The harness logs it. Text built from a file or a command's
  output is where this happens.
- The hook runs once per stage, just before its agents start, and every agent
  of the stage gets the same text. When that is depends on the stage:
  - `orientation` and `planning`: one after the other, after
    `before_planning` and before orientation starts. No plan exists yet, and
    neither `after_planning` nor `before_implementation` has run. The orientation agent only reads, so
    its text is for what it should look at: a directory that maps your
    services to repositories, say. With the experimental repository
    classifier on (`HARNESS_EXP_CLASSIFIER_SKIP_ORIENTATION`), a task whose
    repositories it settles runs no orientation agent, and the `orientation`
    text is not used.
  - `implementation`: after `before_implementation`.
  - `review_fix`: when the review begins, whether or not the review then
    finds something to fix. Not at all when review is off
    (`HARNESS_REVIEW_ENABLED=false`).
  - `comment`, `review`, `ci_result`: after `followup_start`.
- The text is not saved. After a restart the hook runs again, and a resumed
  agent gets what it returns then.
- The hook has no task or plan argument. To make the text depend on the
  task, save what you need under `ctx.state_dir` in `before_planning`, keyed
  by `ctx.task.inbox_id`; to make it depend on the plan, do the same in
  `after_planning`.

The text is an instruction to a model, not a control. Enforce anything that
must hold in your own code.

### Run an agent of your own

`ctx.run_agent` runs an agent and returns its answer. Use it for work that
needs judgement and not only code: choosing what to test from the plan, or
checking the finished change.

```python
from harness.plugins import AgentOutput, Plugin, PluginContext, hook


class Suites(AgentOutput):
    suites: list[str]
    reason: str


class Checks(Plugin):
    name = "acme.checks"
    requires_api = 1

    @hook("after_planning")
    def choose(self, ctx: PluginContext, plan: dict) -> dict:
        answer = ctx.run_agent(
            f"Choose the test suites for this task:\n\n{plan['task']}",
            name="choose",
            system_prompt="You choose test suites. Read the code; change nothing.",
            output=Suites,
            model_stage="planning",
        )
        return {"suites": answer.suites}
```

The agent is the kind the harness's own stages run. It reads and writes files
and runs commands in the workspace, with the harness's model settings,
retries and logs. For a task whose source shows progress messages, it posts
progress where the task's person follows the task. It gets one prompt and
works until it answers; the call returns then.

| Argument | What it is |
|---|---|
| `prompt` | The agent's task. |
| `name` | The agent's name within your plugin: lowercase letters, digits, `.`, `_` and `-`. Use a different name for each agent the plugin runs in one round. |
| `system_prompt` | The agent's instructions. Optional. |
| `output` | A class that extends `AgentOutput`. The agent answers with that structure, and the call returns an instance of it. Without it, the call returns the text of the agent's last message. |
| `model_stage` | The harness stage whose model and reasoning effort the agent runs with: `orientation`, `planning`, `plan_review`, `implementation` (the default), `distillation`, `review` or `followup`. |
| `model`, `reasoning_effort` | Each replaces that one setting of the stage. Read them from `ctx.settings` to give your plugin a model setting of its own. |
| `resume` | `True` makes a call after a restart continue the conversation the one before it left ([below](#an-agent-and-a-restart)). `False` by default: every call starts a conversation of its own. |
| `subagents` | `False` takes away the agent's tool for handing work to agents of its own. `True` by default. |
| `shell_env` | Variables added to the environment of the commands the agent runs. |

- **`AgentOutput` is a pydantic model.** Extend it for the answer and for
  every model nested in the answer. It gives the model provider a closed
  schema with every field required, which a structured answer needs. Write a
  field that may be absent as `X | None`; a default is not sent to the model.
- **The call raises when it cannot give you an answer:** the model fails after
  the harness's retries, the answer does not fit `output`, an argument is
  wrong, or the hook call was already over. A hook that lets that pass is a
  failed hook, logged like any other.
- **It works only in a hook that runs for a task.** In `daemon_start` it
  raises.
- **Nothing limits what the agent does** beyond what limits the harness's own
  agents. "Change nothing" in a system prompt is an instruction to a model,
  not a control.
- **The agent gets no text from `prompt_fragments`**, yours or another
  plugin's. The harness also does not give it the repositories' own
  instructions (`AGENTS.md`, the knowledge directory), as it does for its
  implementation agents. Put what the agent needs in `system_prompt` and
  `prompt`.

#### An agent's time and the hook's budget

The harness waits for your agent as it waits for the agents of its own
stages. The time a hook spends inside `ctx.run_agent` does not count against
the hook's budget, and the next stage does not start until the agent has
answered or failed. The budget is for your own code: what the hook does
before, between and after its agents. In
[`security_poc`](#try-a-proof-of-concept) an agent's time does count, and the
harness waits for no agent past the budget.

- An agent has no time limit of its own. What bounds it is the sandbox's
  lifetime (`SANDBOX_TIMEOUT_SECONDS`, 30 minutes by default), as for the
  agents of the harness's stages. A hook whose agent may run long needs a
  longer sandbox lifetime.
- When the hook's own time is used up while an agent is running, the harness
  still waits for that agent. Then it moves on and drops what the hook
  returns, as for any hook over its budget.
- Once a hook call is over, your plugin can start no agent with that `ctx`:
  `ctx.run_agent` raises. That holds for a hook the harness has moved on
  from, and for a thread your hook started and returned without. An agent
  has a shell in the workspace, so none may start beside a later stage.
- An agent that such a thread already has running when your hook returns is
  waited for too.
- Any hook that runs for a task may call it. `after_planning`,
  `after_implementation` and `before_commit` are where it fits best: their
  result is saved, so a restart does not run the agent again once the hook
  has returned.

#### An agent and a restart

The harness saves the agent's conversation on the task's volume as it goes.
When a model call fails and the harness retries, the agent goes on from its
last step and does not start its work again.

With `resume=True` the conversation also outlives the call. When the sandbox
restarts in the middle of the agent's work, the hook is called again, and the
same `ctx.run_agent` call continues that conversation where it stopped. The
prompt is not sent a second time, so the agent does not start again on top of
what it already did.

- The conversation is found by your plugin's name, the hook the call is made
  from, the agent's `name` and the round, so keep `name` the same from one
  release of your plugin to the next.
- Two hooks never share a conversation, even under one `name`: a later hook
  starts its own and sends its own prompt.
- Use `resume=True` in `after_planning`, `after_implementation` and
  `before_commit`. Their result is saved, so once the hook has returned it is
  not called again. In another hook, every later call would continue a
  conversation that has already ended.
- The same holds within one hook: a second `resume=True` call under one
  `name` continues the first call's conversation and ignores its own prompt.
  With `resume=True`, one name is one prompt and one answer.
- Without `resume`, every call starts a conversation of its own, and a call
  after a restart starts from nothing. That is right for an agent that only
  reads, and for one that must look again each time it is asked.
- A conversation saved without `resume` is deleted when the call returns or
  raises, since no later call can find it. One saved with `resume=True` stays
  on the task's volume. The harness does not remove it.

### Report a preview

A preview is a link the control plane publishes for a task. It opens a
service the task's sandbox runs, so a reviewer can try the change
([previews](preview.md) has what a deployment needs for it). The
harness starts no services. A plugin does, and tells the control plane which
there are with a manifest:

```json
{
  "version": 1,
  "services": [
    {"name": "web", "port": 3000, "protocol": "http", "primary": true},
    {"name": "api", "port": 8080, "protocol": "http"}
  ],
  "notes": ["Sign in as demo@example.com"]
}
```

- `name` is how the link reaches the service, so it is unique in a manifest:
  1 to 63 letters, digits, `_` or `-`, starting with a letter or a digit.
  At least one service and at most 50.
- `protocol` is `http`, `https`, `ws`, `wss`, `grpc` or `tcp`. It is shown on
  the task's page; nothing is routed on it.
- `version` is `1`.
- `primary`, on at most one service, is the one the task's link opens. With
  none, the link opens a page that lists every service.
- `notes` are up to ten short lines shown on that page as plain text.

Previews are on for a sandbox when `ctx.preview.config` is not `None`. The
control plane decides that; a plugin needs no setting of its own for it.
Check it before starting anything that only a preview needs.

There are two ways to report, because a stack often takes longer to start
than a hook may run:

```python
import json

from harness.plugins import Plugin, PluginContext, hook

MANIFEST = {"version": 1, "services": [{"name": "web", "port": 3000, "protocol": "http", "primary": True}]}


class Server(Plugin):
    name = "acme.server"
    requires_api = 1

    @hook("before_implementation")
    def start(self, ctx: PluginContext, plan) -> None:
        if ctx.preview.config is None:
            return
        ctx.state_dir.mkdir(parents=True, exist_ok=True)
        manifest = ctx.state_dir / "manifest.json"
        manifest.write_text(json.dumps(MANIFEST))
        # The server takes minutes to come up: leave a process behind that
        # reports once it answers, and start the server. `exec` makes the
        # server the process `once` watches: a shell that ran it in the
        # background would exit when the report is done, and the next call
        # would start a second server.
        ctx.spawn(
            ["sh", "-c", f"harness preview-ready --manifest {manifest} --wait --inbox-id {ctx.task.inbox_id} & exec npm start"],
            log="server.log",
            once="server",
            cwd=ctx.workspace / "app",
        )
```

- **`ctx.preview.ready(manifest)`** reports from the hook itself, for
  services that already answer. It returns `False` and writes nothing when
  previews are off, and raises `ValueError` for a manifest that does not fit.
- **`harness preview-ready --manifest <file>`** is the same as a command, for
  a process started with `ctx.spawn`. With `--wait` it first waits, 15 minutes
  unless `--timeout <seconds>` says otherwise, until the primary service
  answers with a success status, or until every service answers when none is
  primary. It exits 0 when it reported, 1 for a manifest that does not fit, 3
  when nothing answered in time, and 4 when previews are off.
- **The check is on the pod's address, not on `localhost`.** A link reaches a
  service from outside the sandbox. A dev server that listens on loopback only
  never passes: make it listen on `0.0.0.0`.
- **Report again whenever the services come up again.** The last report is
  what the link uses, and the time of the first one is kept.
- **`ctx.preview.config` is current once a round has started**, not before.
  The control plane writes it before it delivers a message. In `daemon_start`
  of a task's first sandbox there is none yet, and in a sandbox made again
  from the volume it can still name the sandbox before this one, with that
  one's `sandbox_id` and `service_url`.
- `ctx.preview.config` also has `task_id`, `sandbox_id`, `gateway_domain` and
  `service_url(port)`, the address the gateway serves a port at. That address
  changes when the sandbox is made again: use it to configure a service that
  must know its own origin, and never publish it.

### Bring a preview back

A sandbox is removed when its task has been idle for a while, and its
services go with it. The task's volume stays, and so does the preview link.
When someone opens the link, the control plane makes the sandbox again from
the volume and sends it a wake. The harness runs no agent for a wake. It
calls `preview_wake`, and the plugin starts its services again:

```python
    @hook("preview_wake")
    def wake(self, ctx: PluginContext, mode: str, target_service: str | None) -> None:
        if ctx.preview.config is None:
            return
        manifest = ctx.state_dir / "manifest.json"
        report = f"harness preview-ready --manifest {manifest} --wait --inbox-id {ctx.task.inbox_id}"
        app = ctx.workspace / "app"
        if mode == "repair":
            # The same sandbox, and the server no longer answers: replace it.
            # "[n]pm" keeps pkill from matching, and killing, this very shell.
            ctx.spawn(["sh", "-c", f"pkill -f '[n]pm start'; {report} & exec npm start"], log="server.log", cwd=app)
        else:
            ctx.spawn(["sh", "-c", f"{report} & exec npm start"], log="server.log", once="server", cwd=app)
```

- **`mode` is `resume` or `repair`.** A `resume` runs in a sandbox that was
  just made again: nothing of the plugin's is running, and the volume holds
  what earlier hooks saved under `ctx.state_dir`. A `repair` runs in the same
  sandbox as before, when it is alive and a service has stopped answering:
  stop what is left of the service and start it again.
- **`target_service`** is the name of the service the link was opened for, or
  `None` for the task's page. On a `repair` it is the service that does not
  answer.
- **Start in the background and report as before.** The hook has 30 seconds.
  The link's page waits for the ready report, not for the hook, and opens the
  service when it answers.
- **The gateway address is new after a `resume`.** `ctx.preview.config`
  already holds the new sandbox's. A service that was configured with its own
  origin must be configured again.
- **A sandbox can also come back without a wake**, when the task gets a
  message or its pod is replaced. Start the services in `daemon_start` too if
  the preview should be up then. In `daemon_start` the config can still name
  the sandbox before this one: the control plane writes the new one before
  it delivers the first message, which can be after the daemon starts.
- **A repair is asked for at most once in five minutes**, and never within
  five minutes of a wake. A page asks on each load, and a stack that is
  still coming up would be restarted over and over. Still, check in the hook
  that the service is really down before replacing it: a repair can be
  delivered after the round that was running has ended, by which time the
  service may answer again.
- **A task with a failed round gets no wake**, whether the assignment or a
  later comment, review or CI round failed. Its link says so.
- With no plugin that handles `preview_wake`, the sandbox still comes back,
  nothing starts, and the link's page reports after 20 minutes that the
  preview did not come up.

### Try a proof of concept

`security_poc` runs the ticket's proof of concept (PoC) against the
repositories and says whether it still works. It runs in
[security mode](configuration.md#settings-for-the-agent) and nowhere else. An
assignment calls it in two phases:

| Phase | When | The assignment goes on after |
|---|---|---|
| `before` | Once the plan is there, before the implementation, on the commit that each repository started from. | `exploited` |
| `after` | Once the regression test of every changed repository has passed, before anything is committed. | `refused` |

Any other outcome fails the task with a fixed message: could not reproduce
(`before` returned `refused`), still exploitable (`after` returned `exploited`)
or inconclusive (no verdict, with a text for each phase). No setting skips a
phase. A plan with no repository ends the task without a call.

**This hook is experimental.** Its arguments, its answers and when it is called
can change in any release, and it can be removed, without a new
[plugin API version](#versions).

```python
from harness.plugins import Plugin, PluginContext, PocRepo, hook


class Poc(Plugin):
    name = "acme.poc"
    requires_api = 1

    @hook("security_poc")
    def run(self, ctx: PluginContext, phase: str, task: str, repos: tuple[PocRepo, ...]) -> str:
        worked = try_poc(ctx, task, repos)  # your own code
        return "exploited" if worked else "refused"
```

| Argument | What it is |
|---|---|
| `phase` | `before` or `after`. |
| `task` | The task's text. |
| `repos` | A `PocRepo` for each repository of the plan, changed or not. In `after` also for one that only the implementation's output names; `before` did not get that one. The fields: `name`, `path` (its checkout), `base_sha` (the commit without the change) and `tree` (the git tree with the whole change, `None` in `before`). |

- **Return exactly `exploited` or `refused`**, as a plain string. Return
  `refused` only when the PoC ran and did not work. When it could not run, for
  example because the build failed, raise.
- **The hook fails closed.** It is a failure, and never a verdict, when no
  plugin provides the hook, when more than one does, when the hook raises,
  when it overruns its budget, and when it returns anything else. The harness
  logs which one it was, with the type of an exception and not its text.
- **Exactly one plugin may provide it.** With two, neither is called: choose
  one [with `HARNESS_PLUGINS`](#choose-which-plugins-run). A plugin that could
  not be loaded does not count.
- **The budget is 60 minutes of wall-clock time**, and the time of an agent
  counts. An agent that still runs when the hook returns is part of the call:
  the harness waits for it for the rest of the budget. A hook over its budget
  is abandoned, not stopped, and so is an agent it has running.
- **The sandbox's lifetime is shorter than the budget** unless you raise it:
  `SANDBOX_TIMEOUT_SECONDS` is 30 minutes by default. Make it long enough for
  both calls and the work around them. Nothing is posted during a call. A call
  ends with its sandbox, and the next sandbox starts the phase over. A phase
  that never fits fails the task after `MAX_TASK_RETRIES` new sandboxes (3 by
  default), with a message that the sandbox was terminated.
- **The result is not saved**, so a restart can call a phase again. `before` is
  called until an implementation agent has started, and not after that: the
  files can then have a part of the change. Build from `base_sha` all the same,
  not from the files. A repository that is at another commit than the one it
  started from fails the task without a call. `after` is called until it has
  passed, and the check of the commit and pull request texts after it has
  passed too.
- **Try the PoC anew on every call.** Do not run an agent with `resume=True`:
  `before` and `after` are two calls of one hook, and the second would
  [continue the first one's conversation](#an-agent-and-a-restart).
- **Leave the repositories as they were**, and commit nothing in them: build in
  a copy. An edit that `before` leaves becomes part of the change; the harness
  does not look for it. A commit made in `before` fails the task, and so does
  anything that `after` leaves different from what was tested. Stop what you
  start too: a server left from `before` would answer the PoC of `after`.
- **Keep the ticket's text out of the log.** The harness's log gets what the
  hook prints or writes to `ctx.log`. The output of `ctx.spawn` stays on the
  task's volume. `ctx.say` does nothing here, and an agent posts no progress.
  Do not call `ctx.preview.ready`: it publishes a link to the sandbox.
- **Do the set-up in the hook.** `daemon_start` and the other hooks do not run
  in security mode.

### Restarts

The harness restarts an assignment where it stopped. For the three hooks that
return a result:

- The result is saved on the task's volume before it is used,
  keyed by the assignment's inbox id. After a restart the saved result is used
  again and the hook is not called.
- A hook that raised or ran out of budget saved nothing. A restart calls it
  again.
- A task that is assigned again is a new assignment, and its hooks run again.
- `after_implementation` normally runs before the review. When it raised or
  ran out of budget and the daemon then restarts, it is called again wherever
  the assignment has got to, which can be after the review or after the pull
  request is open. Data it returns then is still kept. A pull request section
  it returns then does not reach a pull request that is already open: the
  harness reuses an open pull request without changing its body.
- The same holds for `before_commit`. When it raised or ran out of budget,
  the change was committed without its sections. If the daemon then restarts
  before the assignment is finished, the hook is called again, as long as a
  repository still has a change to commit. By then some of the repositories
  may already be committed, and a section it returns reaches only the pull
  requests that are not open yet.
- Sections are appended in the order their hooks succeed. That is
  `after_implementation` first, unless it failed on the first try and
  succeeded only after a restart that `before_commit` had already passed.
- Saved results stay on the task's volume, under
  `.harness/plugins/_results/<namespace>.<name>/`, outside the plugin's own directory.
  They are small and the harness does not
  remove them.

So a result-returning hook runs at most once per assignment when it
succeeds. Make anything it does outside its return value safe to repeat.

## The context

Each hook gets a `PluginContext`, built for that call:

| Member | What it is |
|---|---|
| `ctx.name` | The plugin's name. |
| `ctx.settings` | The plugin's settings (below). |
| `ctx.state_dir` | The plugin's own directory on the task's volume, `.harness/plugins/<namespace>.<name>/`. It survives a sandbox restart. Create it before writing to it. |
| `ctx.runtime_dir` | The plugin's own directory off the volume. A restart empties it. |
| `ctx.workspace` | The workspace root, with each repo below it. |
| `ctx.log` | A `logging.Logger` named `harness.plugins.<namespace>.<name>`. |
| `ctx.task` | The round the hook runs for, an assignment or a follow-up: `task_key`, `inbox_id` and `run_id`. `None` in `daemon_start`. |
| `ctx.run_agent(prompt, name=...)` | Runs an agent of the plugin's own and returns its answer ([above](#run-an-agent-of-your-own)). |
| `ctx.preview` | Reports what the sandbox serves, as the task's preview: `config` and `ready(manifest)` ([above](#report-a-preview)). |
| `ctx.say(text)` | Posts a short progress line where the task's person follows the task. It does nothing in `daemon_start` and `security_poc`, or for a task whose source shows no progress messages, and never raises. Write it in the first person, about the work. |
| `ctx.spawn(argv, log=..., once=...)` | Starts a detached process and returns its pid without waiting. Its output is appended to `state_dir/<log>`. With `once`, a second call under the same name starts nothing while the first process is alive, and returns `None`. A daemon that restarts in the same sandbox still finds that process, and tells it from an unrelated one that has since been given its pid. Use `once` for anything that must not run twice, such as a server on a fixed port. |

## Settings

A plugin reads its settings from environment variables named
`HARNESS_PLUGIN_<NAMESPACE>_<NAME>_<KEY>`: the plugin's name in upper case
with its dot as an underscore, then the key.
`HARNESS_PLUGIN_EXAMPLE_HELLO_GREETING=hi` is `ctx.settings["greeting"]` in
the `example.hello` plugin.

Set them with `ENV` in your image, or for one deployment with
`sandbox.extraEnv` in the chart
([Sandbox pods](kubernetes/customizing.md#sandbox-pods)), which the control
plane sets on every sandbox. The control plane does not forward
`HARNESS_PLUGIN_*` variables from its own environment: it forwards only the
names in its allowlist (`control-plane/src/forwardedEnv.ts`).

Never put a real secret in a setting. A sandbox holds no real credentials;
iron-proxy adds them to requests on the way out.

## Add a plugin to the harness image

Build an image on top of the harness image
([Extending the harness image](kubernetes/harness-image.md)) and install the
plugin into the harness's environment:

```dockerfile
ARG DEVBOX_VERSION=0.2.0
FROM rudderlabs/devbox-harness:${DEVBOX_VERSION}

COPY my-plugin/ /opt/plugins/my-plugin/
RUN uv pip install --python /opt/harness/.venv/bin/python /opt/plugins/my-plugin \
    && harness plugins check
```

`harness plugins check` loads every installed plugin the way the daemon does
and exits non-zero when one cannot be loaded: an import error, a name without
a namespace, a name that differs from its entry point or would share another
plugin's settings, an unsupported `requires_api`, an unknown hook, two methods
for one hook, or a hook that is `async` or has the wrong arguments. Keep it as
the last step, so a broken plugin fails the image build and never reaches a
sandbox.

The check ignores `HARNESS_PLUGINS_ENABLED` and `HARNESS_PLUGINS`. A plugin
that the image turns off is checked too, so it is not broken on the day
someone turns it on. For the same reason, two installed plugins that would
share settings fail the check even when only one of them is enabled.

`harness plugins list` shows the plugins the daemon would load and their
hooks.

## Choose which plugins run

Two settings decide it:

- `HARNESS_PLUGINS_ENABLED` turns plugins on or off as a whole. It is on by
  default. `false` runs no plugin, whatever `HARNESS_PLUGINS` says.
- `HARNESS_PLUGINS` is a comma-separated list of plugin names, each with its
  namespace: `acme.warmup,acme.verify`. Upper and lower case are the same.
  - Unset or empty: every installed plugin runs, ordered by name.
  - A list: only those plugins run, in that order. A listed name that is not
    installed is logged.

The control plane forwards both to sandboxes, so on Kubernetes you can turn
one plugin or all of them off with `extraEnv`, without building a new image.

## What happens when a plugin is broken

The daemon never fails because of a plugin. A plugin that cannot be loaded is
logged (`daemon: plugin not loaded: …`) and left out, and the others run.
That includes a plugin that takes more than 30 seconds to import and create:
the daemon goes on without it. The
build-time check is what keeps a broken plugin out. It matters most for
[`security_poc`](#try-a-proof-of-concept): when its only plugin is left out, a
task in security mode fails.

## Test a plugin

`harness.plugins.testing.registry_for` builds a registry from plugin classes,
without installing them or starting a daemon. It checks each class the way the
loader does, and raises on one that would not load:

```python
from harness.plugins.testing import registry_for

registry = registry_for([Hello], root=tmp_path, env={"HARNESS_PLUGIN_EXAMPLE_HELLO_GREETING": "hi"})
registry.run("daemon_start")
```

Previews are off in such a registry. To turn them on, write
`root/harness/preview-config.json` with `task_id`, `sandbox_id` and
`gateway_domain`; what the plugin reported is then in
`root/harness/events.jsonl`.

Everything the plugin may write goes under `root`: its state in
`root/state/<namespace>.<name>`, its runtime files in
`root/runtime/<namespace>.<name>`, and the
workspace at `root/workspace`.

A test never reaches a model. To test a hook that calls `ctx.run_agent`, pass
`agents`, a function that answers in the model's place:

```python
from harness.plugins import TaskInfo
from harness.plugins.testing import AgentRequest, registry_for


def answer(request: AgentRequest):
    assert request.name == "choose"
    return {"suites": ["unit"], "reason": "a small change"}


registry = registry_for([Checks], root=tmp_path, agents=answer)
plugin = registry.plugins[0]
ctx = registry.context(
    plugin, task=TaskInfo(task_key="ABC-1", inbox_id="inbox-1", run_id="run-1")
)
assert plugin.hooks["after_planning"](ctx, {"task": "Fix the bug"}) == {"suites": ["unit"]}
```

The function gets each call as an `AgentRequest`, with the call's arguments
as attributes, and returns the agent's answer: text, or for a call with
`output` a mapping or an instance that fits it. What it raises, the call
raises. Without `agents`, a `ctx.run_agent` call raises.

Test `security_poc` with `call_security_poc`, the harness's own call. It
returns the verdict, or `None` for every failure, and calls the hook only when
the test's own environment has `HARNESS_EXP_SECURITY=true`:

```python
import os
from unittest.mock import patch

from harness.plugins import PocRepo, TaskInfo
from harness.plugins.testing import call_security_poc, registry_for


def verdict(*plugins):
    with patch.dict(os.environ, {"HARNESS_EXP_SECURITY": "true"}):
        return call_security_poc(
            registry_for(plugins, root=tmp_path),
            phase="before",
            task="Fix the bug",
            repos=[PocRepo(name="api", path=tmp_path / "workspace/api", base_sha="4f2a91c")],
            info=TaskInfo(task_key="ABC-1", inbox_id="inbox-1", run_id="run-1"),
        )


assert verdict(Poc) == "exploited"
assert verdict() is None  # no plugin provides the hook
```

## Versions

`harness.plugins.API_VERSION` is the plugin API version.

- A new hook or a new context member does not change it.
- Removing a hook or a context member, or changing what one means, raises it.
  The harness then supports the previous version for one more release.
- An experimental hook is outside these rules. Today that is only
  [`security_poc`](#try-a-proof-of-concept).
- Pin the harness image your image builds on, and run `harness plugins check`
  and your plugin's tests when you move to a new one.
