import { Effect } from "effect";
import type { DesktopApi } from "@office/core/desktop/handles";
import type { Jira } from "../../jira.ts";
import { reader } from "./reader.ts";
import { parse } from "./request.ts";

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const invalid = () => json({ error: "Invalid GitHub request" }, 400);

export function githubApi(links: Jira): DesktopApi {
  const read = reader(links);

  return ({ office, request, path }) => Effect.gen(function* () {
    if (request.method !== "GET") {
      return json({ error: "Read only" }, 405);
    }
    if (!["/pulls", "/pull", "/contributions", "/related"].includes(path)) {
      return json({ error: "Not found" }, 404);
    }
    const intent = parse(path, new URL(request.url), links);

    if (!intent) {
      return invalid();
    }
    const reply = yield* read(office.dir, intent);

    return reply === "invalid" ? invalid() : json(reply);
  });
}
