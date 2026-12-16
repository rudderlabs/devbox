# Structured log events

The harness writes a few machine-readable events to stdout as single-line JSON
objects, through the `harness.events` logger in `harness/obs.py`. They sit
among the pod's ordinary log lines and share its `{"level","ts","msg",...}`
shape, so whatever already collects the sandbox's stdout (Loki, CloudWatch,
Stackdriver) gets them for free, and a `json` parse stage reads the fields as
bare keys. The same lines are mirrored to `WORKSPACE/.harness/harness-events.log`.

Every event carries `event` (its name, also the `msg`) and these identity
fields, all strings and all present:

| Field | Meaning |
| --- | --- |
| `harness_stage` | The stage running, from `Stage` (`planning`, `implementation`, `review`, `review-fix`, `distillation`, `ci`, ...). |
| `harness_run_id` | The harness run. One task has one run per assignment and per follow-up round. |
| `harness_task_key` | The tracker's key for the task. |
| `harness_sandbox_id` | `SANDBOX_ID`, else `HOSTNAME`. |

The stage, run and task fields come from the enclosing `timed_stage` block, so
they are empty for work that runs outside one: the commit stage, an agent a
plugin hook starts from a hook that is not inside a timed stage, and
`harness.model_usage` events of a standalone `DeepAgentSession` (for example
from `scripts/` or a test). Inside a stage they are set on every thread the
stage uses: the stages that run several agents at once (planning per
repository, implementation, review, review-fix) submit their jobs through
`harness.threads.ContextThreadPoolExecutor`, which runs each job in a copy of
the submitting thread's context, and LangGraph copies the context into the
threads it runs subagents on.

## `harness.stage_duration`

Emitted once when a `timed_stage` block exits, with the stage's wall-clock time.

| Field | Type | Meaning |
| --- | --- | --- |
| `duration_ms` | number | Wall-clock milliseconds, including idle time between model turns. |
| `outcome` | `ok` or `error` | `error` when the stage raised. |

The commit stage and workspace setup are not timed, and a stage that reuses
its artifact or is skipped by its gates emits nothing, so the sum of a run's
stage durations is less than the run's elapsed time.

## `harness.model_usage`

Emitted once per model call that a `DeepAgentSession.run()` makes, for the
main agent and for every subagent the `task` tool starts, and once for the
repository classification call of the planning stage, which does not go
through a session (its `thread_id` is `classification:<task key>`). The session puts a
LangChain callback handler (`harness/deepagents/usage_events.py`) in the run
config; the config reaches every nested graph, so subagent calls are counted
under their own `agent` name.

| Field | Type | Meaning |
| --- | --- | --- |
| `thread_id` | string | The session's checkpoint thread. |
| `agent` | string | `main` for the session's own agent, else the subagent's name (`lc_agent_name`). |
| `model` | string | The provider's model name from the response, else the configured one. |
| `outcome` | `ok` or `error` | `error` when the provider call raised; then `error_type` names the exception and there are no token fields. |
| `duration_ms` | number | From the request to the full response. |
| `input_tokens`, `output_tokens`, `total_tokens` | integer | From the response's `usage_metadata`; absent when the provider returned none. |
| `cache_read_tokens` | integer | Cached input tokens, when the provider reports them. |
| `cache_creation_tokens` | integer | Cache-write tokens, when the provider reports them. |
| `reasoning_tokens` | integer | Reasoning output tokens, when the provider reports them. |

`input_tokens` includes the cached tokens; the uncached share is
`input_tokens - cache_read_tokens`.

## `harness.tool_duration`

Emitted once per tool call in the same runs, main agent and subagents alike.

| Field | Type | Meaning |
| --- | --- | --- |
| `thread_id` | string | The session's checkpoint thread. |
| `tool` | string | The tool's name. |
| `agent` | string | As in `harness.model_usage`. |
| `subagent` | string | Only for the `task` tool: the `subagent_type` it started. The event's duration is then the subagent's whole run. |
| `outcome` | `ok` or `error` | `error` when the tool raised or returned an error-status message; `error_type` is set when it raised. |
| `duration_ms` | number | Wall-clock milliseconds. |

## Example queries (LogQL)

Tokens per stage over the selected range:

```logql
sum by (harness_stage) (
  sum_over_time({namespace="sandboxes"} | json | event="harness.model_usage"
    | unwrap total_tokens [$__range]))
```

Model calls per agent, errors only:

```logql
sum by (agent) (count_over_time({namespace="sandboxes"} | json
  | event="harness.model_usage" | outcome="error" [$__range]))
```

Time spent inside subagents, by type:

```logql
sum by (subagent) (
  sum_over_time({namespace="sandboxes"} | json | event="harness.tool_duration"
    | tool="task" | unwrap duration_ms [$__range]))
```

These events are not the `HARNESS_EXP_DEEPAGENTS_EVENT_STREAMING` files
described in [deepagents-events.md](deepagents-events.md): those are a richer
per-invocation record written to the workspace, off by default, and not sent to
the log pipeline.
