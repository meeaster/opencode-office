# workflows

An `office` package for the office's repeatable procedures (a deploy, a release, routine maintenance) kept as workflows: skills in the office's `workflows/` folder that the model doesn't see in its skill list. A session finds one with the `workflow_search` tool when the user asks for a workflow by that word, and loads it with the `skill` tool, and OpenCode asks the owner first unless the workflow allows it.

## Install

It is built into `office`. In `office.yaml`:

```yaml
packages:
  - name: workflows
```

Run `office sync`. It has no settings.

## A workflow

A workflow is `workflows/<id>/SKILL.md`, a skill like any other, with the scripts, references and assets it points to beside it. Its folder's name is its ID.

```yaml
---
name: Datadog deploy
description: Deploy Datadog configs from the monitors repo. Use when asked to deploy or roll out Datadog changes.
metadata:
  office/approval: ask   # ask (default) | allow
---
```

`metadata.office/approval` says whether loading it asks the owner: `ask`, the default, or `allow`. Any other value asks.

## What it does

- **Registers the workflows out of the skill list.** Its plugin registers each `workflows/<id>/SKILL.md` as a skill with `autoinvoke: false`: `GET /api/skill` lists it and the `skill` tool loads it by ID, but the model's list of available skills leaves it out. It watches `workflows/`, so a workflow added or edited while OpenCode runs is registered without a sync or a restart. A workflow whose ID another skill already has is left out, and that skill keeps the ID.
- **Ends every workflow with an "After the run" section.** As it registers a workflow, the plugin appends a section telling the session to compare the run with the workflow, append an entry to `journal.md` in the workflow's folder (the date, session, outcome, departures and proposed changes) and propose at most three general changes, as `write-workflow` asks, without editing the workflow. The owner decides; `write-workflow` says how to improve a workflow from its journal. The workflow's `SKILL.md` isn't changed.
- **Finds them with `workflow_search`.** A direct tool, `workflow_search({ query? })`, returns each workflow's `id`, `name` and `description`, never its path or body, so the model loads it through the `skill` tool rather than reading the file. A query's words are matched against the ID, name and description, best match first; without one it lists them all.
- **Asks before a workflow loads.** A permission hook turns the `skill` tool's `allow` into `ask` for a workflow that doesn't say `allow`, so OpenCode shows its usual permission prompt for that ID. A `deny` from the owner's rules stays. A skill the user attaches to a prompt themselves (`@datadog-deploy`) loads without the prompt, since OpenCode treats it as the user's own request.
- **Tells every session.** Its plugin adds a Workflows section to each session's instructions: where workflows are, to use one only when the user asks for a workflow by that word (not whenever a request resembles one), finding it with `workflow_search` and loading it with the `skill` tool, and to write or change one with `write-workflow`.
- **Registers the `write-workflow` skill**, a normal skill in the list, which teaches writing a workflow: starting from a real run, running it in one session or orchestrating subagents, naming each part's models in `config.json` in OpenCode's `provider/model#effort` format, how a run proves it worked, a description that says when to use it, a Gotchas section, scripts for the fixed steps, `config.json` for setup values, and choosing `office/approval`.
- **Seeds `workflows/AGENTS.md`** once, saying what the folder holds. The office owns it afterwards: sync doesn't change it.
- **`office check` warns**, without failing, about a workflow whose ID is also a skill in the office's or home's skill folders (`.opencode/skills`, `.claude/skills`, `.agents/skills`, `~/.config/opencode/skills`) or a package's `skills/`, at any depth; one without a description, which `workflow_search` can match only by ID and name; and an `office/approval` other than `ask` or `allow`.

```text
WARN package workflows: workflows/office/SKILL.md: the ID office is also a skill in /home/me/office/.office/packages/office/skills; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder
WARN package workflows: workflows/bare/SKILL.md has no description, so workflow_search can match it only by its ID and name
```

Workflows run in OpenCode only: Claude Code has no hidden skills its Skill tool can still load.