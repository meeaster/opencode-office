import { join } from "node:path";
import { Effect, FileSystem, Queue, Stream } from "effect";
import { folder, sharedFolder } from "../../workflow.ts";
import { kind, runFile, segment } from "./api.ts";

function resource(path: string) {
  const [id, part, file, extra] = path.split("/");

  if (!segment.test(id) || id === sharedFolder || extra !== undefined) {
    return;
  }
  if (!part || part === "skill" && (!file || file === "SKILL.md")) {
    return id;
  }
  if (part === "runs" && (!file || runFile.test(file))) {
    return path;
  }
  if (!file && ["README.md", "config.json", "journal.md"].includes(part)) {
    return `${id}/documents`;
  }
}

export const watchWorkflows = Effect.fn("workflows.desktop.events")(function* (dir: string, invalidate: (key?: string) => void) {
  const fs = yield* FileSystem.FileSystem;
  const root = join(dir, folder);
  const mounts = yield* Queue.sliding<void>(1);
  const mount = () => { Queue.offerUnsafe(mounts, undefined); };

  // Only watch the office itself for creation or replacement of workflows/.
  const parent = fs.watch(dir, { onReady: mount }).pipe(
    Stream.runForEach(event => Effect.sync(() => {
      if (event.path === folder) {
        mount();
      }
    })),
  );
  const tree = Stream.fromQueue(mounts).pipe(
    Stream.switchMap(() => Stream.unwrap(Effect.gen(function* () {
      if ((yield* kind(root)) !== "Directory") {
        invalidate();
        return Stream.empty;
      }
      return fs.watch(root, { recursive: true, onReady: () => invalidate() });
    }))),
    Stream.runForEach(event => Effect.sync(() => {
      const key = resource(event.path);
      if (key) {
        invalidate(key);
      }
    })),
  );

  yield* Effect.raceFirst(parent, tree);
  return yield* Effect.fail(new Error("Workflow watcher closed"));
});
