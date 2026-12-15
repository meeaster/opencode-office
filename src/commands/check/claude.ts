import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { path as searchPath } from "../../lib/env.ts";

/**
 * A line for an office whose `packages` don't select the `claude` package while a `claude` is on `path`
 * (this process's `PATH` unless given): its Claude Code sessions get none of the office's
 * instructions. Nothing otherwise.
 */
export const claudeNote = Effect.fn("check.claudeNote")(function* (packages: ReadonlyArray<{ readonly name: string }>, given?: string) {
  if (packages.some((entry) => entry.name === "claude")) {
    return undefined;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = given ?? (yield* searchPath);

  for (const dir of path.split(":")) {
    const candidate = join(dir || ".", "claude");
    const info = yield* fs.stat(candidate).pipe(Effect.orElseSucceed(() => undefined));

    if (info?.type === "File" && (info.mode & 0o111) !== 0) {
      return `Claude Code is on PATH (${candidate}), and Claude Code sessions here get none of the office's instructions; \`yield* Claude()\` in office.ts brings them`;
    }
  }

  return undefined;
});
