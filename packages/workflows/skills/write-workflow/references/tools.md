# Workflow tools and model calls

Use a script for a command sequence. Use a workflow tool when the coordinator needs
typed inputs and a structured result, or when code needs to control the order,
concurrency or completeness of model work. A small workflow needs neither.

## One operation

For `workflows/triage/tools/review.ts` tell the coordinator in `skill/SKILL.md`:
“Call `wf_triage__review` with the service notes. Report every row. If `complete`
is false, name the failures instead of filling in missing judgments.” Each `.ts`
or `.js` file directly in `tools/` supplies one default export. The plugin derives
`wf_<workflow>__<file>` from the two kebab-case names, replacing hyphens with
underscores. Keep the result within 64 characters. Use a letter to start the filename.

Keep module initialization free of side effects: these are trusted plugin modules,
imported during discovery, including in ordinary sessions. Do work in `execute`.
Use Effect schemas for JSON inputs and outputs. Use `ctx.directory` for the absolute
workflow root, `ctx.config` for its settings and `ctx.signal` to cancel external work.

```ts
import { Schema } from "effect"

const Item = Schema.Struct({ id: Schema.NonEmptyString, note: Schema.String })
const Decision = Schema.Struct({
  action: Schema.Literals(["page", "ticket", "observe"]),
  reason: Schema.NonEmptyString,
})
const Failure = Schema.Struct({ id: Schema.String, ok: Schema.Literal(false), error: Schema.String })
const Row = Schema.Union([
  Failure,
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(true), value: Decision }),
])

export default {
  description: "Classify the supplied incident notes; return every service in input order.",
  input: Schema.Struct({ services: Schema.Array(Item) }),
  output: Schema.Struct({
    complete: Schema.Boolean,
    rows: Schema.Array(Row),
    failures: Schema.Array(Failure),
  }),
  async execute({ services }, ctx) {
    return ctx.map(services, {
      concurrency: ctx.config.concurrency,
      run: service => ctx.generate({
        role: "reviewer",
        prompt: "Classify impact: page for immediate harm, ticket for follow-up, observe otherwise. Explain briefly.",
        data: service.note,
        output: Decision,
      }),
    })
  },
}
```

Set `concurrency` (integer 1–32) and `models.reviewer` in the caller's `config.json`.
The role selects the first listed available `provider/model#effort`. An unavailable
role fails the item. A failed inference doesn't silently switch providers.

## Choose the least expensive reliable path

- **Code** enumerates the inventory, filters known noise, groups exact duplicates,
  validates outputs and checks coverage. Preserve a way back to the original evidence.
  Collect large inputs inside the tool; passing raw logs through the coordinator first
  spends tokens before filtering.
- **`ctx.generate`** makes one bounded judgment over supplied data in a fresh session
  without a tool loop (90-second timeout). Omit `output` for text. With an output
  schema, the plugin requests JSON and rejects invalid answers and extra fields.
- **`ctx.agent`** takes the same arguments but runs a fresh `explore` session with
  tools (five-minute timeout). Use it when the worker needs to look for evidence.
  Give it a standalone brief and absolute paths to relevant references. These sessions
  and generation sessions are removed after use. They don't inherit the coordinator's
  workflow tools. For implementation work use the normal subagent tool.
- **`ctx.map`** requires unique nonempty input IDs. It binds one returned value to
  each input itself. The callback should return a single validated value without
  repeating the ID. Missing values, mismatched IDs, validation errors and thrown errors
  become failure rows. The caller decides whether partial results are useful.
- Code can sequence multiple stages. Check `complete` before asking a stronger model
  to synthesize evidence. An agent may repeat a tool call; make writes idempotent
  where a repeat would matter.

## Verify

Use a fresh session in the intended office. Check that another workflow can't use
the tool. Exercise a bad input and a failed item as well as a successful run.
Read the resulting `runs/*.json`: check per-execution model usage and compactions,
the expected item count against the tool result, and pricing coverage before comparing costs.