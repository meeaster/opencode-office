---
name: write-workflow
description: Write or improve one of the office's workflows, the repeatable procedures in workflows/<id>/ such as a deploy, a release or routine maintenance. Use when the user asks to make, turn something into, change or fix a workflow, or to make a procedure they just did repeatable.
---
# Writing a workflow

A workflow is a skill in the office's `workflows/<id>/SKILL.md`, left out of the model's skill list. A later session finds it with `workflow_search`, which matches the user's request against its ID, name and description, and loads it with the `skill` tool. Write it for that session: a capable agent that knows the tools but not this office's procedure.

## Where it goes

- `workflows/<id>/`, with `SKILL.md` and whatever it points to (`scripts/`, `references/`, `assets/`, `config.json`).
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
- **Setup values in `config.json`** beside `SKILL.md`: account IDs, URLs, channel names, anything that differs between offices or changes over time. When a value the workflow needs is missing, ask the user for it and save it there.
- **End with a Gotchas section.** Start it small, with what you already know goes wrong. Each time a run goes wrong, add one line: what happened and what to do instead. It is the part that grows.

## Changing one

Find it with `workflow_search` and load it with the `skill` tool first, as for a run: loading it may ask the owner, and that approval is what lets you read and edit its files. Keep the description a trigger, add to Gotchas rather than rewriting the steps after a failed run, and keep the ID: renaming the folder changes how it is found.