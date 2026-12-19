import { Effect, Schema, Stream } from "effect"
import type { Scope } from "effect"
import { Plugin, Skill } from "@opencode/plugin/effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { officeRootOf, packageFolderOf, readAppliedSettings } from "@office/core/sdk/applied-settings"

type SkillInfo = { id: string; autoinvoke?: boolean }
type Tool = {
  name: string
  execute(input: Record<string, string>, caller?: Record<string, string>): Effect.Effect<{ output: unknown }, string>
}
type Evaluation = { action: string; effect: string; resources: Array<string> }
type Hook = (input: Evaluation) => Effect.Effect<void>
type Handler = (input: { sessionID: string; prompt: object }) => Effect.Effect<void>
const moduleShape = Schema.is(Schema.Struct({
  default: Schema.Struct({ effect: Schema.declare((value): value is (ctx: { location: { directory: string } }) =>
    Effect.Effect<void, never, Scope.Scope> => typeof value === "function") }),
}))
const load = (name: string) => Effect.promise(async () => {
  const loaded: unknown = await import(join(import.meta.dir, "..", name, "server.js"))
  if (!moduleShape(loaded)) { throw new Error("Invalid plugin " + name) }
  return loaded.default
})

// An isolated second instance exercises permission decisions without approving
// anything on the live server. Use the exact module the server loaded.
const verify = Effect.fn("verify")(function* (root: string) {
  const tools = new Map<string, Tool>()
  const skills = new Map<string, SkillInfo>()
  const hooks: Array<Hook> = []
  const handlers: Array<Handler> = []
  const entries: Record<string, string> = {}
  const registered = Effect.succeed({ dispose: Effect.void })
  let denied = true
  const host = {
    location: { directory: root + "/nested" },
    skill: {
      transform: (fn: (editor: { add(x: SkillInfo): void; get(id: string): SkillInfo | undefined }) => void) => Effect.sync(() => fn({ add: x => skills.set(x.id, x), get: id => skills.get(id) })),
      list: () => Effect.succeed({ data: [...skills.values()] }),
      reload: () => Effect.void,
    },
    tool: {
      transform: (fn: (editor: { add(x: Tool): void }) => void) => Effect.sync(() => fn({ add: x => tools.set(x.name, x) })),
      hook: () => registered, reload: () => Effect.void,
    },
    event: { subscribe: () => Stream.empty },
    permission: {
      hook: (_: string, fn: Hook) => Effect.sync(() => hooks.push(fn)),
      assert: (input: Evaluation) => denied && input.action === "skill" && input.resources[0] === "demo"
        ? Effect.fail("denied") : Effect.void,
    },
    session: {
      hook: (name: string, fn: Handler) => Effect.sync(() => { if (name === "prompt") { handlers.push(fn) } }),
      instructions: { entry: { put: ({ key, value }: { key: string; value: string }) => Effect.sync(() => { entries[key] = value }) } },
    },
  }
  for (const name of ["workflows", "knowledge", "office", "worktrees", "scratch", "artifact-share"])
    { yield* (yield* load(name)).effect(host) }
  for (const fn of handlers) { yield* fn({ sessionID: "ses_test", prompt: {} }) }
  const evaluation = { effect: "allow", action: "skill", resources: ["demo"] }
  for (const fn of hooks) { yield* fn(evaluation) }
  const tool = (name: string) => {
    const found = tools.get(name)
    if (!found) { throw new Error("Missing tool " + name) }
    return found
  }
  const inspect = () => tool("workflow_inspect").execute({ id: "demo" }, {})
  const blocked = yield* Effect.flip(inspect())
  denied = false
  const allowed = yield* inspect()
  const result = yield* tool("workflow_search").execute({ query: "demo" })
  writeFileSync(join(root, "contracts.json"), JSON.stringify({
    blocked, allowed: Schema.decodeUnknownSync(Schema.Struct({ definition: Schema.String }))(allowed.output).definition.includes("Sample body"), entries,
    search: result.output, effect: evaluation.effect, hidden: skills.get("demo")?.autoinvoke === false,
  }))
})

export default Plugin.define({
  id: "probe",
  effect: ctx => Effect.gen(function* () {
    const root = yield* officeRootOf(import.meta.dir)
    const folder = yield* packageFolderOf(import.meta.dir, "probe")
    const previous = yield* ctx.storage.get("sentinel")
    const run = Effect.runSyncWith(yield* Effect.context<never>())
    const read = () => run(readAppliedSettings(root, "probe"))
    yield* ctx.storage.set("sentinel", read().version)
    yield* ctx.skill.transform(editor => {
      const settings = read()
      const asset = readFileSync(join(folder, "data/value"), "utf8").trim()
      editor.add(Schema.decodeUnknownSync(Skill.Info)({
        id: "fixture-" + settings.version + "-" + asset, name: "probe",
        description: "Reports this generation", content: "ok", path: join(folder, "data/value"),
      }))
      writeFileSync(join(root, "probe.json"), JSON.stringify({
        previous, version: settings.version, asset, privateRead: settings.local === "private-fixture",
      }))
    })
    yield* Effect.scoped(verify(root)).pipe(Effect.catchCause(error =>
      Effect.sync(() => writeFileSync(join(root, "contract-error"), String(error)))))
  }).pipe(Effect.orDie),
})
