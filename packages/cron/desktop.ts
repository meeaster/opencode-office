import { join } from "node:path";
import { Clock, Effect, FileSystem, Stream } from "effect";
import { desktop } from "@office/core/desktop/handles";
import type { DesktopApi, DesktopEvents } from "@office/core/desktop/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";
import { followServices, load, unitDir } from "./desktop/server/score.ts";
import { timerUnit } from "./effective.ts";

export const handle: DesktopApi = ({ office, path, request }) => {
  if (request.method !== "GET" || path !== "/score" || new URL(request.url).search) {
    return Effect.succeed(Response.json({ error: "Not found" }, { status: 404 }));
  }
  return load(office).pipe(
    Effect.map(data => Response.json(data)),
    Effect.orElseSucceed(() => Response.json({ error: "Schedule unavailable" }, { status: 422 })),
  );
};

export const events: DesktopEvents = ({ office, invalidate }) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const changed = Effect.sync(() => invalidate("score"));
  const midnight = Effect.gen(function* () {
    yield* Effect.sleep(86_400_000 - (yield* Clock.currentTimeMillis) % 86_400_000);
    yield* changed;
  }).pipe(Effect.forever);
  const units = unitDir();
  const unitChanges = (yield* fs.exists(units)) ? fs.watch(units, { onReady: () => invalidate() }).pipe(
    Stream.filter(event => event.path.startsWith(timerUnit(office, ""))),
    Stream.debounce("100 millis"),
    Stream.tap(() => changed),
  ) : Stream.never;
  yield* Effect.raceAllFirst([
    fs.watch(join(office.dir, ".office/runtime"), { onReady: () => invalidate() }).pipe(
      Stream.filter(event => event.path === "desired.json" || event.path === "synced.json"),
      Stream.runForEach(() => changed),
    ),
    Stream.make(undefined).pipe(
      Stream.concat(unitChanges),
      Stream.switchMap(() => Stream.fromEffectDrain(followServices(office, changed))),
      Stream.runDrain,
    ),
    midnight,
  ]);
  return yield* Effect.fail(new Error("Cron watcher closed"));
});

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
    yield* desktop.apis.add(ctx, { handle, events });
  }),
});
