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
    if (["config", "packages", "test", "pnpm-workspace.yaml", ".office"].includes(event.path)) {
      mount();
    }
  })));
  const inputs = Stream.fromQueue(mounts).pipe(
    Stream.switchMap(() => Stream.unwrap(Effect.gen(function* () {
      // Keep watching the manifest while an edit leaves it temporarily invalid.
      const trees = yield* inputTrees(dir).pipe(Effect.orElseSucceed(() => ["config", "packages"]));
      const folders: Array<string> = [];
      const parents = trees.some(path => path.startsWith("test/")) ? ["test"] : [];
      for (const path of [...trees, ...parents, ".office", ".office/runtime", ".office/packages"]) {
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
        Stream.flatMap(path => fs.watch(join(dir, path), { onReady, recursive: trees.includes(path) }).pipe(
          Stream.filter(event => path !== "test" || trees.includes(join("test", event.path))),
          Stream.map(event => ({ path, file: event.path })),
        ), { concurrency: "unbounded" }),
      );
    }))),
    Stream.runForEach(({ path, file }) => Effect.sync(() => {
      if (path === "test") {
        mount();
      } else if (path === ".office") {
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
