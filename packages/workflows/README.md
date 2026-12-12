# workflows

An `office` package for the office's repeatable procedures (a deploy, a release, routine maintenance) kept as workflows: skills in the office's `workflows/` folder that the model doesn't see in its skill list. A session finds one with the `workflow_search` tool when the user asks for a workflow by that word, and loads it with the `skill` tool, and OpenCode asks the owner first unless the workflow allows it.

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
---
```

`metadata.office/approval` says whether loading it asks the owner: `ask`, the default, or `allow`. Any other value asks.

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
- **Ends every workflow with an "After the run" section.** As it registers a workflow, the plugin appends a section telling the session to compare the run with the workflow, append an entry to `journal.md` in the workflow's folder (the date, session, outcome, departures and proposed changes) and propose at most three general changes, as `write-workflow` asks, without editing the workflow. The owner decides; `write-workflow` says how to improve a workflow from its journal. The workflow's `SKILL.md` isn't changed.
- **Finds them with `workflow_search`.** A direct tool, `workflow_search({ query? })`, returns each workflow's `id`, `name` and `description`, never its path or body, so the model loads it through the `skill` tool rather than reading the file. A query's words are matched against the ID, name and description, best match first; without one it lists them all.
- **Asks before a workflow loads.** A permission hook turns the `skill` tool's `allow` into `ask` for a workflow that doesn't say `allow`, so OpenCode shows its usual permission prompt for that ID. A `deny` from the owner's rules stays. A skill the user attaches to a prompt themselves (`@datadog-deploy`) loads without the prompt, since OpenCode treats it as the user's own request.
- **Tells every session.** Its plugin adds a Workflows section to each session's instructions: where workflows are, to use one only when the user asks for a workflow by that word (not whenever a request resembles one), finding it with `workflow_search` and loading it with the `skill` tool, and to write or change one with `write-workflow`.
- **Registers the `write-workflow` skill**, a normal skill in the list, which teaches writing a workflow: starting from a real run, running it in one session or orchestrating subagents, naming each part's models in `config.json` in OpenCode's `provider/model#effort` format, how a run proves it worked, a description that says when to use it, a Gotchas section, scripts for the fixed steps, `config.json` for setup values, and choosing `office/approval`.
- **Seeds `workflows/AGENTS.md`** with the layout and loading rules. Sync updates an unedited copy.
- **`office check` warns**, without failing, about a missing README, a misplaced entrypoint, a workflow whose ID is also a skill in the office's or home's skill folders (`.opencode/skills`, `.claude/skills`, `.agents/skills`, `~/.config/opencode/skills`) or a package's `skills/`, at any depth; one without a description, which `workflow_search` can match only by ID and name; and an `office/approval` other than `ask` or `allow`.

```text
WARN package workflows: workflows/office/skill/SKILL.md: the ID office is also a skill in /home/me/office/.office/packages/office/skills; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder
WARN package workflows: workflows/bare/skill/SKILL.md has no description, so workflow_search can match it only by its ID and name
```

Workflows run in OpenCode only: Claude Code has no hidden skills its Skill tool can still load.
