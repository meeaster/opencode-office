import { join } from "node:path";
import { Effect, FileSystem, Queue, Stream } from "effect";
import { publication } from "./inventory.ts";

export const watchPackages = Effect.fn("office.desktop.events")(function* (dir: string, invalidate: (key?: string) => void) {
  const fs = yield* FileSystem.FileSystem;
  const mounts = yield* Queue.sliding<void>(1);
  const mount = () => { Queue.offerUnsafe(mounts, undefined); };
  const root = fs.watch(dir).pipe(Stream.runForEach(event => Effect.sync(() => {
    if (event.path === "office.yaml" || event.path === "office.lock") {
      invalidate("packages");
    }
  })));
  const published = fs.watch(join(dir, ".office"), { onReady: mount }).pipe(
    Stream.runForEach(event => Effect.sync(() => {
      if (["selection.json", "unavailable.json", "packages"].includes(event.path)) {
        mount();
      }
    })),
  );
  // Publication swaps whole directories. Watch only the package roots, never local build trees.
  const metadata = Stream.fromQueue(mounts).pipe(
    Stream.switchMap(() => Stream.unwrap(Effect.gen(function* () {
      const { links, paths } = yield* publication(dir);
      const folders = [links, ...Array.from(paths.values()).flatMap(path => path ? [join(dir, path)] : [])];
      let remaining = folders.length;
      const onReady = () => {
        if (--remaining === 0) {
          invalidate();
        }
      };
      return Stream.fromIterable(folders).pipe(
        Stream.flatMap(folder => fs.watch(folder, { onReady }).pipe(
          Stream.map(event => ({ folder, path: event.path })),
        ), { concurrency: "unbounded" }),
      );
    }))),
    Stream.runForEach(event => Effect.sync(() => {
      if (event.folder === join(dir, ".office/node_modules/@office")) {
        mount();
      } else if (["package.json", ".source.json", "skills", "plugin", "desktop", "executor-app", "compose.yaml", "seed"].includes(event.path)) {
        invalidate("packages");
      }
    })),
  );
  yield* Effect.raceAllFirst([root, published, metadata]);
  return yield* Effect.fail(new Error("Package watcher closed"));
});
