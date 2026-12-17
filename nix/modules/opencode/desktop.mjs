import { Effect, Queue } from "effect"
import { snapshot } from "./desktop/server/api.ts"
import { contextRoute, verifiedGet } from "./desktop/server/context.ts"
import { connection } from "./desktop/server/local.ts"
import { watch } from "./desktop/server/events.ts"
import { run } from "./effect.mjs"
import settings from "./settings.json"

const requests = await run(Queue.sliding(1))
export const events = ({ invalidate }) => void run(watch(requests, invalidate))
export function handle({ office, path, request }) {
  return run(Effect.gen(function* () {
    if (!new URL(request.url).search) {
      if (path.startsWith("/context/")) {return yield* contextRoute(office, path, yield* verifiedGet(office))}
      if (path === "/snapshot" || path === "/activity") {
        const local = yield* connection(office).pipe(Effect.orElseSucceed(() => null))
        const full = path === "/snapshot"
        const data = yield* snapshot(office, local, full)
        if (full && data.state === "verified") {
          yield* Queue.offer(requests, local.get)
          data.installed = settings.version
        }
        return Response.json(data, { headers: { "Cache-Control": "no-store" } })
      }
    }
    return Response.json({ error: "Not found" }, { status: 404 })
  }))
}
