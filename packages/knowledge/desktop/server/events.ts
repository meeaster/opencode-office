import { dirname, join, relative } from "node:path";
import { Effect, FileSystem, Queue, Stream } from "effect";
import type { DesktopEvents } from "@office/core/desktop/handles";
import { kind, reviewFolder } from "./api.ts";

const watch = Effect.fnUntraced(function* (root: string, review: boolean, invalidate: () => void) {
  const fs = yield* FileSystem.FileSystem;
  const mounts = yield* Queue.sliding<void>(1);
  const mount = () => { Queue.offerUnsafe(mounts, undefined); };
  mount();
  yield* Stream.fromQueue(mounts).pipe(
    Stream.switchMap(() => Stream.unwrap(Effect.gen(function* () {
      let parent = dirname(root);
      while (parent !== dirname(parent) && (yield* kind(parent)) !== "Directory") {
        parent = dirname(parent);
      }
      const next = relative(parent, root).split("/")[0];
      const mounted = (yield* kind(root)) === "Directory" && (yield* fs.realPath(root)) === root;
      const outer = fs.watch(parent, mounted ? {} : { onReady: invalidate }).pipe(
        Stream.filter(event => event.path === next),
        Stream.tap(() => Effect.sync(mount)),
      );
      if (!mounted) {
        return outer;
      }
      const inner = fs.watch(root, { recursive: !review, onReady: invalidate }).pipe(
        Stream.filter(({ path }) => review ? /^review\.sqlite(?:-wal|-journal)?$/.test(path)
          : !path.split("/").some(part => part.startsWith("."))),
      );
      return Stream.merge(outer, inner);
    }))),
    Stream.runForEach(() => Effect.sync(invalidate)),
  );
  return yield* Effect.fail(new Error("Knowledge watch closed"));
});

export const events: DesktopEvents = ({ office, invalidate }) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.realPath(office.dir);
  return yield* Effect.raceFirst(
    watch(join(dir, "knowledge"), false, () => invalidate("library")),
    watch(reviewFolder(dir), true, () => invalidate("review")),
  );
});
