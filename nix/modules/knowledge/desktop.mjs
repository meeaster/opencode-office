import { knowledgeApi } from "./desktop/server/api.ts"
import { events as changes } from "./desktop/server/events.ts"
import { run, watch } from "./effect.mjs"
import settings from "./settings.json"
export const handle = ({ office, request, path }) =>
  run(knowledgeApi(office.dir, request.method, path, new URL(request.url).searchParams, settings))
export const events = input => watch(changes(input))
