---
name: fanout
description: Runs a batch of subagents from one Code Mode script that returns one compact result, so the session wakes once per batch instead of once per worker. Use when work splits into independent pieces for workers (one per file, unit, topic, finding or test slice), or when asked to fan out, delegate or orchestrate.
---

# Fan-out

The office's pattern for a batch of workers. The `codemode-agents` skill holds the API (`agent()`, `agent.start()`, `llm()`, schemas, running calls together): load it too before writing the script. If `agent` is undefined inside `execute`, OpenCode's `codemode_agents` flag is off for this server; tell the user, since `office check` says why.

## Fan out or not

Fan out when each piece is **independent once its interfaces are fixed**: its files, names, shapes and the check that says it is done are settled before any worker starts. Write those down first, in a contract file the briefs point to. If you can't, the split is wrong, or the work isn't ready to split.

Keep it in this session when the work is small or tightly coupled: every handoff costs a brief, a worker's start-up and a check of its result, and one session pays none of them.

## Before the batch

1. **Write each worker's brief to a file**: goal, the files it owns and nothing else, the contract sections to read (by path, never pasted), context it can't find itself, done-when as an exact command, and a reply section saying what goes in each schema field. Rules every worker shares go in one shared file the briefs name.
2. **Choose a model per role.** A cheap, fast model at high effort for narrow, well-specified work (build one file against a contract, review one unit, research one topic, fix listed items); a stronger model where judgement decides (verifying the whole, weighing findings). `#variant` on the model sets its effort, for example `provider/model#high`; `tools.opencode.models` lists the IDs and variants.
3. **Give each role a schema**: an object, every field required, `additionalProperties: false`, with a `reply` string for the full reply and a few small fields the batch summary needs: counts, a verdict enum, a one-line note, lists of IDs. Make a field required where you would otherwise send a follow-up, such as proof for each fix.

## One batch, one script

One `execute` call starts the whole batch, waits for it, writes each worker's full result to a file and returns only a summary:

```js
const root = "/absolute/project/path"
const batch = "build"
const Result = {
  type: "object", additionalProperties: false,
  required: ["reply", "passed", "failed", "stopped", "openQuestions"],
  properties: {
    reply: { type: "string", description: "Your full reply, as your brief's Reply section says" },
    passed: { type: "integer" }, failed: { type: "integer" },
    stopped: { type: "string", description: "Empty if you finished; else where you stopped and why" },
    openQuestions: { type: "array", items: { type: "string" } },
  },
}
const once = async (name, attempt) => {
  const file = `${root}/runs/${batch}/${name}${attempt > 1 ? `-${attempt}` : ""}.md`
  try {
    const { reply, ...fields } = await agent(`Your brief is at ${root}/briefs/${name}.md. Read it in full, then do what it says.`,
      { model: "provider/cheap-model#high", label: `${batch} ${name}`, schema: Result })
    await Bun.write(file, `${reply}\n\n${JSON.stringify(fields, null, 2)}\n`)
    return { name, ok: fields.stopped === "", passed: fields.passed, failed: fields.failed, questions: fields.openQuestions.length, stopped: fields.stopped.slice(0, 120) }
  } catch (error) {
    await Bun.write(file, `FAILED: ${error}\n`)
    return { name, ok: false, error: String(error).slice(0, 160) }
  }
}
const worker = async (name) => {
  const first = await once(name, 1)
  return first.ok ? first : { ...(await once(name, 2)), firstAttempt: first.stopped ?? first.error }
}
return await Promise.all(["money", "ledger", "settle"].map(worker))
```

- **The prompt is one sentence** pointing to the brief. A file the script itself needs, such as the list of units, it reads once with `Bun.file`; the caller's context never holds it.
- **Independent workers run together**, and `worker()` catches its own failures, so one failure never hides the others' results; with steps that can throw outside it, use `Promise.allSettled`. **Dependent steps run in order**: `await` each before starting the next, such as verifier slices against one running build, or a check that needs the builders' files.
- **A worker that failed, stopped early, or couldn't run because of its own tool error gets one fresh worker** (a new `agent()` call, not `retries`, which repeats the task in the same session). If the second one also fails, the summary says so; decide from there rather than looping.
- **The summary stays small**: a row per worker with ok or failed and the few fields you decide from. Replies, evidence and findings stay in `runs/`.

## After the batch

- If `execute` says the script moved to the background, end your turn: you are notified once when it finishes. Start nothing else and don't poll.
- Open a `runs/` file only when the summary says it needs you (a failure, open questions, findings to triage), and only the part you need; read several in one call.
- Re-run each worker's done-when check yourself, piped to a short summary, before you count the batch done.
- Bring to the user only what needs their decision. Everything else stays in the files.