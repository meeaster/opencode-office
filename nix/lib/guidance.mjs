import { Effect, Option } from "effect"
import { officeRootAt, readAppliedSettings } from "@office/core/sdk/applied-settings"

export const officeInstructions = Effect.fn("office.officeInstructions")(function* (folder) {
  const root = yield* officeRootAt(folder)
  if (Option.isNone(root)) { return "" }
  return (yield* readAppliedSettings(root.value, "office")).text
})
