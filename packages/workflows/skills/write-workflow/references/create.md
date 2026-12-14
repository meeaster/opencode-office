## Start from a real run

Before writing, pin down what is being automated: what starts it, what it needs, what done
looks like, and what must never happen. Then write from a real run, not from memory:

1. **This session did it.** The steps, commands, output and surprises are already in
   context; write from them.
2. **A past session did it.** Find it in the session history and read what actually happened.
3. **Neither.** Do it once now as a recorded run. Run it yourself or, if delegation is authorized, give it to a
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

## Frontmatter

```yaml
---
name: Datadog deploy
description: Deploy Datadog configs from the monitors repo. Use when asked to deploy or roll out Datadog changes.
metadata:
  office/approval: ask   # ask (default) | allow
  office/model: provider/model#high   # optional
---
```

- **The description is a trigger, not a summary.** Say what it does in a phrase, then when to use it: "Use when…", with the words the user will say ("roll out", "ship", the system's name). Search also sees the ID and name.
- **Choose `office/approval`.** Loading a workflow asks the owner unless it says `allow`. Anything that changes something outside the office (deploys, pushes, messages, tickets, cloud resources) asks. Use `allow` only for read-only or office-local work the owner wants to run unattended. Leave it out to ask.
- **`office/model` is optional.** It names the model, with optional `#effort`, that runs the workflow when the user asks for a subagent run; see [orchestration](orchestrate.md). Leave it out to use the session's model.
