## Local first, shared on the second use

Keep a step inline or in `skill/references/<task>.md` until **two actual workflows**
need the same procedure. Several workers in one workflow still count as one use.
Similar names alone don't count: a release PR and an incident PR may need different
formats. Keep a distinct procedure local even when a shared one exists.

When a second workflow needs the same behavior, check `workflows/_shared/` for a fit.
To extract one, move only the common procedure into `workflows/_shared/<id>/SKILL.md`
with the same frontmatter as a workflow, its own relative resources and clear inputs and result.
Keep it independent of its callers. Update both workflows to say when to load it
with the `skill` tool and what context to supply. For example:

> When a PR was requested, load `workflow/create-pr` with the skill tool. Supply the
> branch and test results. Include the incident link and return the PR URL.

Shared skills are hidden from everyday discovery and `workflow_search`. They have
their own approval setting and no run journal. Check both callers after extraction;
inspect each existing caller and shared definition with `workflow_inspect` before editing.
