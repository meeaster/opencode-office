// `office init <dir>`: a new office from the template, with the built-in
// knowledge and browser packages, as a git repository on branch main. Its office.yaml starts at the tool's
// versions, which office.lock pins.
import { changeText, isFailure } from "../lib/change.ts";
import { Console, Effect, FileSystem, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { basename, join, resolve } from "node:path";

import { git } from "../git.ts";
import { installHook } from "../features/machine/hook.ts";
import { installedTool } from "../features/tools/host-tools.ts";
import { plain } from "../lib/plain.ts";
import { OfficeFlag } from "./invocation.ts";
import { loadOffice, OfficeError } from "../office.ts";
import { defaultPins, writeLock } from "../versions.ts";
import { copyTemplate, sync } from "./sync.ts";

/** What `office init` prints last: what a new office needs before it runs. */
export function nextSteps(dir: string): string {
  return `Next: review ${join(dir, "office.yaml")} (set your OpenCode server's url, add a git identity, select packages such as repos),
then run office setup in ${dir}.`;
}

export const init = Effect.fn("init.init")(function* (target: string, name: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const dir = resolve(target);
  const officeName = name ?? basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const present = yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false));

  if (present && (yield* fs.readDirectory(dir).pipe(Effect.mapError(error => new OfficeError({ message: error.message })))).length > 0) return yield* new OfficeError({ message: `${dir} is not empty` });

  yield* copyTemplate("template/office", dir, {
    OFFICE: officeName,
    OPENCODE_VERSION: defaultPins.opencode.version,
    CLAUDE_VERSION: defaultPins.claude.version,
    CODEX_VERSION: defaultPins.codex.version,
    EXECUTOR_VERSION: defaultPins.executor.version,
    MISE_VERSION: defaultPins.mise.version,
    SFW_VERSION: defaultPins.sfw.version,
  });
  yield* plain(() => writeLock(dir, defaultPins));

  // Installs the built-in office, knowledge and browser packages from this executable, writes the
  // browser package's mise tools and links the plugins they register.
  const changes = yield* sync(yield* plain(() => loadOffice(dir)));
  const failures = changes.filter(isFailure).map(changeText);

  // main whatever git's default branch is on this machine.
  if (!(yield* fs.exists(resolve(dir, ".git")).pipe(Effect.orElseSucceed(() => false)))) yield* plain(() => git(["init", "--quiet", "--initial-branch=main", dir]));

  if (failures.length) {
    // The first sync's tools install through mise, which setup installs on a host that has none.
    const setup = (yield* plain(() => installedTool("mise"))) === undefined ? ` This host has no mise yet: office setup in ${dir} installs it with the office's tools (unattended: office setup --install-deps) and syncs.` : "";

    return yield* new OfficeError({ message: `${failures.join("\n")}\nInitial sync failed in ${dir}; fix the failures and run office sync.${setup}` });
  }

  // The gitleaks hook guards the first commit too, when this machine already has the office's
  // pre-commit; otherwise office setup installs both.
  const created = yield* plain(() => loadOffice(dir));
  const hook = yield* plain(() => installHook(created));

  return { dir, changes: hook === undefined ? changes.map(changeText) : [...changes.map(changeText), hook] };
});

export const initCommand = Command.make(
  "init",
  {
    dir: Argument.Directory("dir").pipe(Argument.withDescription("the new office's folder: missing or empty")),
    name: Flag.String("name").pipe(Flag.withMetavar("name"), Flag.withDescription("the office's name; the folder's name by default"), Flag.optional),
  },
  ({ dir, name }) => Effect.gen(function* () {
    const { dir: created, changes } = yield* init(dir, Option.getOrUndefined(name));

    for (const line of changes) yield* Console.log(line);

    yield* Console.log(`created the office in ${created}`);
    yield* Console.log(nextSteps(created));
  }),
).pipe(
  Command.withDescription("create an office from the template"),
  // Accepted, as every command but update accepts it, though init acts on no existing office.
  Command.withGlobalFlags([OfficeFlag]),
);
