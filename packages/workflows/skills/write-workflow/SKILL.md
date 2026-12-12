---
name: write-workflow
description: Write or improve one of the office's workflows, the repeatable procedures in workflows/<id>/ such as a deploy, a release or routine maintenance. Use when the user asks to make, turn something into, change or fix a workflow, make a procedure they just did repeatable, or share a skill between workflows.
---
# Writing a workflow

A workflow's entrypoint is hidden from the model's skill list. A later session finds it with `workflow_search`, which matches the user's request against its ID, name and description, and loads it with the `skill` tool. Write it for that session: a capable agent that knows the tools but not this office's procedure.

## Start from a real run

Before writing, pin down what is being automated: what starts it, what it needs, what done
looks like, and what must never happen. Then write from a real run, not from memory:

1. **This session did it.** The steps, commands, output and surprises are already in
   context; write from them.
2. **A past session did it.** Find it in the session history and read what actually happened.
3. **Neither.** Do it once now as a recorded run. Either run it yourself or give it to a
   subagent briefed to do the task and return a record: each step with its command and
   output, each decision and why, what went wrong, what needed the user, and how it knew it
   was done. If the run changes anything outside the office, it is a real run, so ask the
   owner first.

What surprised the run becomes the first Gotchas.

## Package and README

Give each workflow one entrypoint, `workflows/<id>/skill/SKILL.md`. Put scripts,
references and assets beside it under `skill/`. Resolve paths from the skill's base
directory: `references/…` for local instructions, `../config.json` for optional
settings. The package adds journal instructions for `../journal.md`.

Write `workflows/<id>/README.md` for someone deciding whether to run it. In plain
English give an example request, required inputs, what happens in order, where it
may stop or ask, what it can change, what they get back and settings they can adjust.
A paragraph can suffice. Keep commands and agent instructions in the skill. Update
the README whenever the user's experience changes.

## Local first, shared on the second use

Keep a step inline or in `skill/references/<task>.md` until **two actual workflows**
need the same procedure. Several workers in one workflow still count as one use.
Similar names alone don't count: a release PR and an incident PR may need different
formats. Keep a distinct procedure local even when a shared one exists.

When a second workflow needs the same behavior, check `workflows/_shared/` for a fit.
To extract one, move only the common procedure into `workflows/_shared/<id>/SKILL.md`
with the frontmatter below, its own relative resources and clear inputs and result.
Keep it independent of its callers. Update both workflows to say when to load it
with the `skill` tool and what context to supply. For example:

> When a PR was requested, load `workflow/create-pr` with the skill tool. Supply the
> branch and test results. Include the incident link and return the PR URL.

Shared skills are hidden from everyday discovery and `workflow_search`. They have
their own approval setting and no run journal. Check both callers after extraction;
load existing workflows through the usual approval path before changing them.

## Decide what needs a model

Use code for collection, normalization, validation and coverage checks. Filter before
sending data to a model, keeping the underlying evidence reachable. Use one generation
for a judgment over supplied data, an agent when it has to choose what to investigate.
Escalate when evidence warrants it. If a workflow needs a typed tool, bounded parallel
jobs, or model calls from code, read [references/tools.md](references/tools.md).

## Single session or orchestrated

- **Single session** (the default): the session that loads the workflow does every step.
  This fits work that is sequential and stays small enough for one context.
- **Orchestrated**: the session conducts. It hands parts to subagents and combines what they
  return. Use this when parts can run at once, when a part would flood the context
  (gathering logs, reading many files), or when a part suits a different model.

Give each worker a standalone brief: the task, this run's inputs, scope, sources,
limits and the evidence to return. Point it to just its local reference (absolute path)
or shared skill ID. Keep routing, reconciliation of conflicting findings and the final
journal entry with the coordinator. Prefix the native subagent's short description
with its model role, e.g. `[gather] Inspect logs`, for automatic role attribution.

## Models and effort

Assign a model role to each delegated task. Several tasks can use the same role.
Name only roles in instructions, references, shared skills and briefs. Put concrete
model IDs and effort only in the calling workflow's `config.json`, under `models`,
in preference order. Use available providers in `provider/model#effort` format:

```json
{
  "models": {
    "gather": ["openai/gpt-6-luna#high", "claude-agent/haiku#high"],
    "verify": ["claude-agent/sonnet#medium"]
  }
}
```

Instruct the coordinator to read `../config.json` before dispatch, resolve the role
to the first available permitted entry and pass it to the subagent tool. If none
works, ask rather than silently substituting. A single session uses the user's model.

## Verify

End with how the run proves it worked, beyond commands exiting 0: a query, a status check,
the thing itself responding. When a wrong result is costly, verify with a subagent that
didn't do the work, on its own model. Judge a run by the tools' own records (output, logs,
the system's state), not by what a model says about itself: a model can misreport even which
model it is. Report what was checked.

## Where it goes

- The ID is the folder's name: lowercase words joined by hyphens, such as `datadog-deploy`, and not the ID of any other skill. `office check` warns when it is; a clashing workflow isn't loaded.
- `office check` also warns about a missing description and an approval that isn't `ask` or `allow`. Run it after writing one.

## Frontmatter

```yaml
---
name: Datadog deploy
description: Deploy Datadog configs from the monitors repo. Use when asked to deploy or roll out Datadog changes.
metadata:
  office/approval: ask   # ask (default) | allow
---
```

- **The description is a trigger, not a summary.** Say what it does in a phrase, then when to use it: "Use when…", with the words the user will say ("roll out", "ship", the system's name). It is all `workflow_search` sees.
- **Choose `office/approval`.** Loading a workflow asks the owner unless it says `allow`. Anything that changes something outside the office (deploys, pushes, messages, tickets, cloud resources) asks. Use `allow` only for read-only or office-local work the owner wants to run unattended. Leave it out to ask.

## The body

- **Skip what the agent already knows.** No explaining Git, the CLI or the cloud. Write what is particular to this procedure: which repository, which account, the order, the checks, what "done" looks like.
- **Scripts for the fixed steps, judgment for the rest.** Put a command sequence that must run the same way every time in `scripts/` and say when to run it and what its output means. Leave reading results, handling surprises and talking to the user to the agent; don't railroad it through steps it can decide.
- **Keep `SKILL.md` short.** The steps and the decisions in it; long details (an API's quirks, a full checklist, examples) in `references/` files it names and says when to read.
- **Setup values in `../config.json`**: account IDs, URLs, channel names, anything that differs between offices or changes over time. When a value the workflow needs is missing, ask the user for it and save it there.
- **End with a Gotchas section.** Start it small, with what you already know goes wrong. Each time a run goes wrong, add one line: what happened and what to do instead. It is the part that grows.

## Changing one

Find it with `workflow_search` and load it with the `skill` tool first, as for a run: loading it may ask the owner, and that approval is what lets you read and edit its files. Keep the description a trigger, add to Gotchas rather than rewriting the steps after a failed run, and keep the ID: renaming the folder changes how it is found.

## Improving from runs

Every workflow ends with an "After the run" section the package adds when it registers it: each run appends an entry to `journal.md` in the workflow's folder and proposes changes. When improving a workflow from them:

- Use the plugin's `runs/*.json` to compare steps, costs and compactions across similar
  runs. Check capture and pricing coverage first. Investigate repeated tool calls,
  oversized outputs or frequent automatic compactions before changing models.
- Read the journal across runs, not only the last entry. A departure that recurs, or one that cost a lot, is worth a change; one that happened once usually isn't.
- Turn it into one general line, preferably in Gotchas, rather than new steps or a special case for that run's data.
- Leave out what a capable agent would do anyway; the guidance above still holds.
- Mark each proposal in the journal `(accepted)` or `(declined)`, so later runs don't propose it again.