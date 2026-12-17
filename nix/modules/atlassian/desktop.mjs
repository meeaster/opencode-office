import { jiraApi } from "./desktop/api.ts"
import { run } from "./effect.mjs"
import settings from "./settings.json"
const read = await run(jiraApi(settings.jira))
export const handle = input => run(read(input))
