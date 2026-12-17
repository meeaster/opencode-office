import { githubApi } from "./desktop/server/api.ts"
import { run } from "./effect.mjs"
import settings from "./settings.json"
const read = githubApi(settings.jira)
export const handle = input => run(read(input))
