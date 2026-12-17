import { workflowsApi } from "./desktop/server/api.ts"
import { watchWorkflows } from "./desktop/server/events.ts"
import { run, watch } from "./effect.mjs"
export const handle = ({ office, request, path }) =>
  run(workflowsApi(office.dir, request.method, path, new URL(request.url).searchParams))
export const events = ({ office, invalidate }) => watch(watchWorkflows(office.dir, invalidate))
