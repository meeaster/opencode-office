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

The one model outside `config.json` is `metadata.office/model` in the entrypoint's
frontmatter: the model for the coordinator when the user asks for a subagent run.
Set it when the procedure suits a particular model or effort. A model named in the
request wins, and a run in the user's own session ignores it.
