import { Cache, Clock, Data, Effect, Exit, Schema } from "effect";
import type { DesktopApi } from "@office/core/desktop/handles";
import { board, detail, Key, readAs } from "./jira.ts";
import { twg } from "./twg.ts";

interface Settings {
  site: string;
  boards: ReadonlyArray<number>;
}
class Resource extends Data.Class<{
  readonly dir: string;
  readonly me: string;
  readonly key: string;
}> {}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
const Account = Schema.Struct({ accountId: Schema.NonEmptyString });

export const jiraApi = Effect.fn("atlassian.api")(function* (settings: Settings | undefined, run: typeof twg = twg) {
  const site = settings?.site ?? "";
  const read = (dir: string) => (args: ReadonlyArray<string>) => run(dir, site, args);
  const cache = yield* Cache.makeWith(({ dir, me, key }: Resource) => Effect.gen(function* () {
    const data = key === "active" || key === "backlog"
      ? { boards: yield* Effect.forEach(settings?.boards ?? [], id => board(read(dir), id, key === "backlog", me), { concurrency: 3 }) }
      : yield* detail(read(dir), key, site, me);
    const now = yield* Clock.currentTimeMillis;
    return { ...data, site, viewer: new Bun.CryptoHasher("sha256").update(me).digest("hex"), asOf: new Date(now).toISOString() };
  }), { capacity: 32, requireServicesAt: "lookup", timeToLive: exit => Exit.isSuccess(exit) ? "60 seconds" : 0 });

  const handle: DesktopApi = ({ office, request, path }) => Effect.gen(function* () {
    if (request.method !== "GET") {
      return json({ error: "Read only" }, 405);
    }
    if (!["/config", "/active", "/backlog", "/issue"].includes(path)) {
      return json({ error: "Not found" }, 404);
    }
    const params = new URL(request.url).searchParams;
    if (path === "/config" && !params.size) {
      return json({ site });
    }
    const key = path === "/issue" ? params.get("key") : path.slice(1);
    const refresh = params.get("refresh") === "1";
    if (path === "/config" || params.size !== Number(refresh) + (path === "/issue" ? 2 : 0)
      || !key || (path === "/issue" && (!Schema.is(Key)(key) || params.get("site") !== site))) {
      return json({ error: "Invalid Jira request" }, 400);
    }
    if (!settings) {
      return json({ error: "Set jira.site and jira.boards in Atlassian() to browse Jira." }, 503);
    }
    const account = yield* readAs(read(office.dir), ["whoami"], Account);
    const resource = new Resource({ dir: office.dir, me: account.accountId, key });
    if (refresh) {
      yield* Cache.invalidate(cache, resource);
    }
    return json(yield* Cache.get(cache, resource));
  }).pipe(
    Effect.timeout("52 seconds"),
    Effect.catch(error => Effect.succeed(json({ error: typeof error === "string" ? error : "Jira took too long. Refresh to retry." }, 503))),
  );
  return handle;
});
