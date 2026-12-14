import { randomBytes, randomInt } from "node:crypto";
import { Clock, Deferred, Effect, Exit, Result, Semaphore } from "effect";
import type { Jira } from "../../jira.ts";
import { contributions } from "./contributions.ts";
import { gh, response } from "./gh.ts";
import type { Failure } from "./gh.ts";
import { detail, list } from "./pulls.ts";
import { confirm, document } from "./queries.ts";
import type { Intent } from "./request.ts";

const token = () => randomBytes(16).toString("hex");
const blocked = (reason: Failure, deadline?: number) => ({
  status: "blocked" as const, reason, retryAt: deadline ? new Date(deadline).toISOString() : undefined,
});

type Projection = NonNullable<ReturnType<typeof detail | typeof list | typeof contributions>>;

interface Snapshot {
  status: "ok" | "partial";
  viewer: { login: string; epoch: string };
  asOf: string;
  value: Projection["value"] & { next?: string };
  coverage: string;
  unavailable?: Array<string>;
}
type Reply = Snapshot | ReturnType<typeof blocked> | "invalid";
interface Cursor {
  resource: string;
  after: string | null;
  head?: string;
  offset: number;
  expires: number;
}
interface Entry {
  result: Snapshot;
  expires: number;
  refreshed: number;
  next?: string;
}

function remember<A>(map: Map<string, A>, key: string, value: A, limit: number) {
  map.delete(key);
  map.set(key, value);
  const oldest = map.keys().next();
  if (map.size > limit && !oldest.done) {
    map.delete(oldest.value);
  }
}

export function reader(links: Jira, run = gh) {
  const lock = Semaphore.makeUnsafe(1);
  const pending = new Map<string, Deferred.Deferred<Reply>>();
  const cache = new Map<string, Entry>();
  type Row = NonNullable<ReturnType<typeof list>>["value"]["rows"][number];
  const associations = new Map<string, { row: Row; expires: number }>();
  const cursors = new Map<string, Cursor>();
  let office: string | undefined;
  let epoch = token();
  let identity: { id: string; login: string } | undefined;
  let gate: { reason: Failure; deadline: number } | undefined;
  let limits = 0;
  let failures = 0;

  function clear() {
    epoch = token();
    identity = undefined;
    cache.clear();
    associations.clear();
    cursors.clear();
  }

  function stop(reason: Failure, now: number, until = 0) {
    if (reason === "auth" || reason === "changed" || reason === "tool" || reason === "unavailable") {
      clear();
      gate = reason === "auth" ? { reason, deadline: 0 } : undefined;
    } else if (reason === "limited") {
      const delay = Math.min(900_000, 60_000 * 2 ** limits++);
      gate = { reason, deadline: (until > now ? until : now + delay) + randomInt(250, 1000) };
    } else if (reason === "offline" || reason === "timeout") {
      gate = { reason, deadline: now + [5000, 15_000, 60_000][Math.min(failures++, 2)] };
    }
    return blocked(reason, gate?.deadline);
  }

  const load = Effect.fnUntraced(function* (dir: string, intent: Intent, key: string, generation: string) {
    const { target, page, refresh } = intent;
    const start = yield* Clock.currentTimeMillis;

    if (epoch !== generation) {
      return blocked("changed");
    }
    if (gate && (gate.deadline > start || (gate.reason === "auth" && !refresh))) {
      return blocked(gate.reason, gate.deadline);
    }
    const resource = JSON.stringify(target);
    const cursor = page ? cursors.get(page) : undefined;

    if (page && (!cursor || cursor.resource !== resource || cursor.expires <= start)) {
      return "invalid" as const;
    }
    const entry = cache.get(key);
    const warm = entry && entry.expires > start && (!refresh || start - entry.refreshed < 5000)
      && (!entry.next || cursors.has(entry.next));
    const offset = cursor?.offset ?? 0;
    const batch = target.path === "/related" ? { ...target, repositories: target.repositories.slice(offset, offset + 5) } : target;
    const query = warm ? confirm : document(batch, cursor?.after ?? null, start, links.length > 0);
    const output = yield* Effect.result(run(dir, query));
    const now = yield* Clock.currentTimeMillis;

    if (Result.isFailure(output)) {
      return stop(output.failure, now);
    }
    const result = response(output.success, now);

    if ("reason" in result) {
      return stop(result.reason, now, result.deadline);
    }
    const { data, viewer, unavailable } = result;
    if (identity && (identity.id !== viewer.id || identity.login !== viewer.login)) {
      return stop("changed", now);
    }
    identity = { id: viewer.id, login: viewer.login };
    failures = 0;
    gate = undefined;
    if (result.limited) {
      stop("limited", now, result.deadline);
    } else {
      limits = 0;
    }
    if (warm && !unavailable.size) {
      remember(cache, key, entry, 32);
      return entry.result;
    }

    cache.delete(key);
    const projected = target.path === "/pull" ? detail(target, data, links, unavailable)
      : target.path === "/contributions" ? contributions(viewer, String(query.variables.start), String(query.variables.now), unavailable)
      : list(target, links, result);

    if (!projected || "head" in projected) {
      const head = projected?.head;
      for (const [id, prior] of cursors) {
        if (prior.resource === resource && (!head || prior.head !== head)) {
          cursors.delete(id);
          cache.delete(`${resource}:${id}`);
        }
      }
      if (!projected) {
        cache.delete(`${resource}:`);
        return blocked("unavailable");
      }
      if (cursor && cursor.head !== head) {
        cache.delete(`${resource}:`);
        // The client restarts from page one when the returned SHA moves.
        return {
          status: "partial" as const, viewer: { login: viewer.login, epoch }, asOf: new Date(now).toISOString(),
          coverage: "Head changed", unavailable: ["checks"], value: { ...projected.value, contexts: [] },
        };
      }
    }
    // Detail, authored lists and related searches all update the same viewer-scoped projection.
    if (target.path === "/related" && refresh && !page) {
      for (const [url, { row }] of associations) {
        if (row.jira?.site === target.site) {
          associations.delete(url);
        }
      }
    }
    const value = projected.value;
    const rows = "rows" in value ? value.rows : "row" in value ? [value.row] : [];
    for (const row of rows) {
      const url = row.url.toLowerCase();
      if (row.issues.length) {
        remember(associations, url, { row, expires: now + 60_000 }, 256);
      } else {
        associations.delete(url);
      }
    }
    if (target.path === "/related" && "rows" in value) {
      value.rows = [...associations.values()]
        .flatMap(({ row, expires }) => expires > now && row.issues.some(issue => issue.site === target.site && issue.key === target.key) ? [row] : [])
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    const after = "after" in projected ? projected.after : undefined;
    const more = target.path === "/related" && offset + 5 < target.repositories.length;
    const next = after || more ? token() : undefined;

    if (next) {
      remember(cursors, next, {
        resource, head: "head" in projected ? projected.head : undefined,
        after: after ?? null, offset: after ? offset : offset + 5, expires: now + 1_800_000,
      }, 512);
    }
    const snapshot: Snapshot = {
      status: unavailable.size ? "partial" : "ok", viewer: { login: viewer.login, epoch },
      asOf: new Date(now).toISOString(), coverage: projected.coverage,
      value: { ...projected.value, next }, unavailable: unavailable.size ? [...unavailable] : undefined,
    };
    if (target.path !== "/related" && Buffer.byteLength(JSON.stringify(snapshot)) <= 256 * 1024) {
      remember(cache, key, { result: snapshot, expires: now + projected.ttl, refreshed: refresh ? now : -Infinity, next }, 32);
    }
    return snapshot;
  });

  return (dir: string, intent: Intent) => Effect.suspend(() => {
    office ??= dir;
    if (dir !== office) {
      return Effect.succeed(blocked("unavailable"));
    }
    const key = `${JSON.stringify(intent.target)}:${intent.page ?? ""}`;
    const flight = `${epoch}:${key}:${intent.refresh}`;
    const shared = pending.get(flight);

    if (shared) {
      return Deferred.await(shared);
    }
    if (pending.size >= 4) {
      return Effect.succeed(blocked("unavailable"));
    }
    const waiting = Deferred.makeUnsafe<Reply>();
    pending.set(flight, waiting);

    return lock.withPermit(load(dir, intent, key, epoch)).pipe(
      Effect.onExit(exit => Effect.sync(() => {
        pending.delete(flight);
        Deferred.doneUnsafe(waiting, Effect.succeed(Exit.isSuccess(exit) ? exit.value : blocked("unavailable")));
      })),
    );
  });
}
