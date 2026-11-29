import { failure, type Change } from "../../lib/change.ts";
import { dirname, join } from "node:path";

import { Effect, FileSystem } from "effect";

import { OfficeError } from "../../office.ts";
import { toolPath } from "../../tool.ts";

const files = [
  { path: "bin/claude", mode: 0o755 },
  { path: "settings.json", mode: 0o644 },
];

// Compared as written, a leading byte order mark included.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** A shell file as this office has it: not a regular file, as this executable's copy, or not yet (`matches` saying whether only its mode differs). */
type Shell = { name: string; target: string; mode: number } & ({ state: "irregular" } | { state: "current" } | { state: "stale"; content: string; matches: boolean });

/** The shell files, each compared with this office executable's copy. */
const inspect = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = (path: string) => fs.readFile(path).pipe(Effect.map((bytes) => utf8.decode(bytes)));

  return yield* Effect.forEach(files, ({ path, mode }) => Effect.gen(function* () {
    const name = `.office/claude/${path}`;
    const target = join(root, name);
    const current = yield* fs.lstat(target).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    if (current !== undefined && current.type !== "File") return { name, target, mode, state: "irregular" } satisfies Shell;

    const content = yield* read(toolPath(`template/claude/${path}`));
    const matches = current !== undefined && (yield* read(target)) === content;

    if (matches && (current.mode & 0o777) === mode) return { name, target, mode, state: "current" } satisfies Shell;

    return { name, target, mode, state: "stale", content, matches } satisfies Shell;
  }));
});

const officeFailure = Effect.mapError((error: { readonly message: string }) => new OfficeError({ message: error.message }));

const irregular = (name: string) => `${name} is not a regular file; move it aside and run office sync`;

/** What `office check` reports of the shell files. They are tool-owned; the root mise.toml that exposes them is not. */
export const claudeProblems = Effect.fn("claude.claudeProblems")(function* (root: string) {
  const problems: string[] = [];

  for (const file of yield* inspect(root).pipe(officeFailure)) {
    if (file.state === "irregular") problems.push(irregular(file.name));
    else if (file.state === "stale") problems.push(`${file.name} is missing or differs from this office executable's copy; run office sync`);
  }

  return problems;
});

/** Writes the shell files that differ from this office executable's copy, as sync does; one that isn't a regular file is a failed change. */
export const writeClaudeFiles = Effect.fn("claude.writeClaudeFiles")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const changes: Change[] = [];

  for (const file of yield* inspect(root).pipe(officeFailure)) {
    if (file.state === "irregular") changes.push(failure(`FAILED: ${irregular(file.name)}`));

    if (file.state !== "stale") continue;

    if (!file.matches) {
      yield* fs.makeDirectory(dirname(file.target), { recursive: true }).pipe(officeFailure);
      yield* fs.writeFileString(file.target, file.content, { mode: file.mode }).pipe(officeFailure);
    }

    yield* fs.chmod(file.target, file.mode).pipe(officeFailure);
    changes.push(`wrote ${file.name}`);
  }

  return changes;
});
