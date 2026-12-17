import { Effect, Data } from "effect"
import { secret } from "../../helper/runtime.ts"
import { listener } from "../../helper/listener.ts"
import { serverUnitName, unitState } from "../../unit-state.ts"
import settings from "../../settings.json"

export class PackageError extends Data.TaggedError("PackageError") {}

export const connection = office => Effect.gen(function* () {
  if (!settings.url) {return undefined}
  const address = new URL(settings.url).host
  const unit = yield* unitState(serverUnitName(office.name))
  if (unit.state !== "active" || !unit.pid) {return { address }}
  return yield* Effect.tryPromise(async () => {
    const pid = listener(settings)
    if (pid !== unit.pid) {return { address }}
    const password = await secret(settings.passwordFile)
    const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")
    const get = async (path, signal) => {
      if (!path.startsWith("/api/") || listener(settings) !== pid) {throw Error("Listener changed")}
      return fetch(settings.url + path, { headers: { authorization }, redirect: "error", signal })
    }
    return { address, pid, get }
  })
})
