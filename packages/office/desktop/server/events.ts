import { join } from "node:path";
import { Effect, FileSystem, Queue, Stream } from "effect";
import { isInputFile, inputTrees } from "@office/core/sdk/applied-settings";

export const watchPackages = Effect.fn("office.desktop.events")(function* (dir: string, invalidate: (key?: string) => void) {
  const fs = yield* FileSystem.FileSystem;
  const mounts = yield* Queue.sliding<void>(1);
  const mount = () => { Queue.offerUnsafe(mounts, undefined); };
  const root = fs.watch(dir, { onReady: mount }).pipe(Stream.runForEach(event => Effect.sync(() => {
    if (isInputFile(event.path)) {
      invalidate("packages");
    }
    if (["config", "packages", "test", ".office"].includes(event.path)) {
      mount();
    }
  })));
  const inputs = Stream.fromQueue(mounts).pipe(
    Stream.switchMap(() => Stream.unwrap(Effect.gen(function* () {
      const folders: Array<string> = [];
      for (const path of [...inputTrees, ".office", ".office/runtime", ".office/packages"]) {
        const folder = join(dir, path);
        if ((yield* fs.exists(folder)) && (yield* fs.realPath(folder)) === folder) {
          folders.push(path);
        }
      }
      let remaining = folders.length;
      const onReady = () => {
        if (--remaining === 0) {
          invalidate();
        }
      };
      if (!remaining) {
        invalidate();
      }
      return Stream.fromIterable(folders).pipe(
        Stream.flatMap(path => fs.watch(join(dir, path), { onReady, recursive: inputTrees.includes(path) }).pipe(
          Stream.map(event => ({ path, file: event.path })),
        ), { concurrency: "unbounded" }),
      );
    }))),
    Stream.runForEach(({ path, file }) => Effect.sync(() => {
      if (path === ".office") {
        if (file === "runtime" || file === "packages") {
          mount();
        }
      } else if (path !== ".office/runtime" || file === "desired.json" || file === "synced.json") {
        invalidate("packages");
      }
    })),
  );
  yield* Effect.raceAllFirst([root, inputs]);
  return yield* Effect.fail(new Error("Package watcher closed"));
});
