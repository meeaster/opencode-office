# workflows

An `office` package for the office's repeatable procedures (a deploy, a release, routine maintenance) kept as workflows: skills in the office's `workflows/` folder that the model doesn't see in its skill list. Ask about an existing procedure to search its metadata. Ask to review or change it to inspect the definition. Explicitly request a run to execute it.

## Install

In `office.ts`, add `import { Workflows } from "@office/core/workflows"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Workflows();
```

Run `office sync`. It has no settings.

## Office Desktop

Select [Desktop](../desktop/README.md) and `systemd` alongside `workflows` to
get a native Windows page independent of any session. Browse workflows, read
their README, configuration and journal, and inspect saved runs. The page
reads the same files the plugin writes; no OpenCode connection is needed to
inspect them. Config highlights JSON using the active theme and masks values
under common credential keys.
Keep secrets outside workflow files.

Desktop is read-only. Run workflows in OpenCode. The catalog filters by
the latest saved run. Open a workflow for its history and current documents,
then select a run to inspect its cost by model and role, execution timeline,
tool calls and individual requests. A narrow window shows the selected
record in place of its list. Use the named back control to return.

Desktop watches `workflows/` for catalog, README, config, journal and run
changes. It follows the snapshots OpenCode saves, including new runs and
their final status, and file edits made outside OpenCode. The selected tab,
page and record stay in place. After a service restart Desktop reconnects
and reads a new snapshot. Use **Refresh** to reload the current view.

Running totals reflect the latest saved snapshot. A completed run means
execution finished; check the journal for the outcome. A partial cost covers
only priced requests. Capture gaps describe missing observations separately
from missing prices.

## A workflow

Each `workflows/<id>/` contains a plain-English `README.md` for people and one
`skill/SKILL.md` for the agent. The outer folder supplies the workflow ID. Keep
scripts, references and assets under `skill/`. Keep `journal.md` and optional
`config.json` at the workflow root. Delegated tasks name model roles; the agent
looks up each role's ordered model preferences in `../config.json` under `models`.

A requested run uses the current session and its model. Ask for a subagent, or
name a model, to run the workflow in one subagent instead: that subagent loads
the workflow and becomes its coordinator, with its tools, run record and journal.
Its model is the one named in the request, else the workflow's
`metadata.office/model`, else the session's own. The approval prompt for an `ask` workflow then comes from the subagent's session.

For an existing workflow, move its SKILL.md and supporting resources into `skill/`,
adjust settings paths and add the README. The old entrypoint is not registered.

Start with local references. Only when two workflows need the same procedure,
put it in `workflows/_shared/<name>/SKILL.md`. Each caller explicitly loads
`workflow/<name>` through the skill tool. These skills have their own approval
setting, stay out of the model's list and workflow search, and get no journal
instructions. Hiding a skill does not prevent explicit loading by ID.

Example entrypoint frontmatter:

```yaml
---
name: Datadog deploy
description: Deploy Datadog configs from the monitors repo. Use when asked to deploy or roll out Datadog changes.
metadata:
  office/approval: ask   # ask (default) | allow
  office/model: provider/model#high   # optional, for a run in a subagent
---
```

`metadata.office/approval` says whether loading it asks the owner: `ask`, the default, or `allow`. Any other value asks. `metadata.office/model` names the model, with optional `#effort`, for a run in a subagent.

## Workflow tools and orchestration

For a repeatable shell operation, put a script in `skill/scripts/`. When a step
needs validated input and output or multiple model calls, put a TypeScript or
JavaScript module in `tools/` beside `skill/`. For example,
`workflows/triage/tools/review.ts` becomes `wf_triage__review`. See the
[working pattern and authoring guide](skills/write-workflow/references/tools.md)
for the module format and a full example.

The same plugin registers these operations for the location. A successful workflow
skill load or an explicit skill attachment enables its tools for the coordinator's
primary model requests. Tool handlers also check the calling session. Shared skills
preserve the caller; loading another workflow replaces it. A new user prompt,
interruption or finished run clears access. Children and auxiliary requests don't
inherit it. Tools are outside Code Mode. This is routing, not sandboxing: workflow
modules are trusted local code imported at discovery, before any skill approval.
Edits to tool entry files reload automatically.

Use ordinary code for collection and validation. `ctx.map` runs a bounded set of
jobs and reports missing or failed items in input order. `ctx.generate` asks for
one judgment; `ctx.agent` runs an `explore` session for open-ended research. Both
accept a role from `config.json`, data, a prompt and an optional Effect output
schema. They use temporary sessions. Normal OpenCode subagents are also tracked.

## Run records

The plugin writes `workflows/<id>/runs/<UTC timestamp>_<runId>.json` on activation
and updates it by atomic replacement. See the [v1 JSON Schema](run.schema.json).
The skill tool gives the coordinator the run ID for its journal. Metrics describe
OpenCode execution: a successful turn can still report a business failure. Read
the journal and tool result for that distinction. A new prompt that supersedes an
open run closes it as interrupted. A background subagent's wake-up can continue
the same run. A hard server exit can leave a running snapshot.

- `summary`, `byModel` and `byRole` derive from `requests`. `executions` gives each
  coordinator, child and direct generation its **own** usage. Follow `parentId`
  and `parentToolCallId` for the tree. Concurrent durations overlap. The inference
  that called the entrypoint is included; earlier conversation and discovery are
  excluded. Native subagent descriptions beginning `[role]` supply the role; other
  native workers can have a null role.
- `compactions` records terminal events with session and request IDs. Each execution
  and the summary count completed auto/manual compactions and failures separately.
  The associated request is charged once. `tools` records timing, output size and
  status. No prompts, tool payloads, answers or compaction summaries are copied.
- Each positive OpenCode cost wins. Zero or missing costs use the matching
  models.dev rate (including context tiers, cache and reasoning as output).
  `rates` snapshots applied prices. The machine caches models.dev for a day and can
  use a stale copy offline. A first fetch can finish after the run. Totals are USD
  API equivalents, not subscription bills. `cost.coverage` reports pricing gaps:
  a partial total includes only priced requests, an unknown total is null.
- `capture.gaps` flags missing observations, independently of pricing. Only visible
  steps, compaction events and this plugin's generation results can be priced.
  Internal provider retries and unrelated plugins' auxiliary calls may not expose
  usage. `revision` fingerprints local procedure files and config separately,
  excluding the README, run records and journal; it doesn't hash shared dependencies.

## What it does

- **Registers the workflows out of the skill list.** Its plugin registers each `workflows/<id>/skill/SKILL.md` as a skill with `autoinvoke: false`: `GET /api/skill` lists it and the `skill` tool loads it by ID, but the model's list of available skills leaves it out. It watches `workflows/`, so a workflow added or edited while OpenCode runs is registered without a sync or a restart. A workflow whose ID another skill already has is left out, and that skill keeps the ID.
- **Records outcomes.** The injected instructions ask for one dated line per logical run in `journal.md`, with run IDs, outcome and evidence or next step. Only meaningful exceptions and proposed fixes need bullets. A new user prompt requires reloading the workflow to resume. Recheck the target and completed actions before continuing; link the new metrics segment on the same line. A native permission reply or compaction alone does not start another segment.
- **Finds them with `workflow_search`.** A direct tool, `workflow_search({ query? })`, returns each workflow's `id`, `name` and `description`, plus `model` when its frontmatter sets `office/model`, never its path or body. A query's words are matched against the ID, name and description, best match first; without one it lists them all.
- **Asks before a workflow loads.** A permission hook turns the `skill` tool's `allow` into `ask` for a workflow that doesn't say `allow`, so OpenCode shows its usual permission prompt for that ID. A `deny` from the owner's rules stays. A skill the user attaches to a prompt themselves (`@datadog-deploy`) loads without the prompt, since OpenCode treats it as the user's own request.
- **Inspects without running.** `workflow_inspect({ id })` checks the same native skill permission, including for `workflow/<name>`. It returns the directory and raw definition for review, without activating tools, metrics or journal instructions. A changed entrypoint requires fresh inspection. Supporting files are not pinned. Only an explicitly requested run uses `skill`; inspection does not authorize execution. These routing instructions are not a filesystem sandbox.
- **Registers the `write-workflow` skill**, a normal skill in the list, which teaches writing a workflow: starting from a real run, running it in one session or orchestrating subagents, naming each part's models in `config.json` in OpenCode's `provider/model#effort` format, how a run proves it worked, a description that says when to use it, a Gotchas section, scripts for the fixed steps, `config.json` for setup values, and choosing `office/approval`.
- **Respects optional `workflows/AGENTS.md`.** Use it for local conventions. Sync leaves old copies in place. Compare an old copy with its receipt under `.office/seeds/` and retire only the superseded package guidance, preserving local rules.
- **`office check` warns**, without failing, about a missing README, a misplaced entrypoint, a workflow whose ID is also a skill in the office's or home's skill folders (`.opencode/skills`, `.claude/skills`, `.agents/skills`, `~/.config/opencode/skills`) or a package's `skills/`, at any depth; one without a description, which `workflow_search` can match only by ID and name; an `office/approval` other than `ask` or `allow`; and an `office/model` that isn't `provider/model` or `provider/model#effort`.

```text
WARN package workflows: workflows/write-workflow/skill/SKILL.md: the ID write-workflow is also a skill in /home/me/office/.office/packages/workflows/skills; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder
WARN package workflows: workflows/bare/skill/SKILL.md has no description, so workflow_search can match it only by its ID and name
```

Workflows run in OpenCode only: Claude Code has no hidden skills its Skill tool can still load.
