import { Effect } from "effect"
import { BunServices } from "@effect/platform-bun"
import settings from "./settings.json"

export const run = effect => Effect.runPromise(Effect.provide(effect, BunServices.layer))
export const watch = effect => Effect.runFork(Effect.provide(effect, BunServices.layer).pipe(
  Effect.catchCause(() => Effect.sleep("3 seconds")),
  Effect.forever,
))
export const resolveTool = (_, { name }) => Effect.succeed({ status: "ready", path: settings[name] })
