// `office gui dev <package>`: while a local package's panel is being built, installs its bundle on
// the desktop app's machine each time the build writes it, so the app reloads the panel within
// seconds. Building is the package's own script (such as a `vite build --watch` in its gui/).
import { changeText } from "../lib/change.ts";
import { Clock, Console, Deferred, Effect, Exit, FileSystem, Stream } from "effect";
import { Argument, Command } from "effect/cli";
import { Digest } from "effect/crypto";
import { commandProject, OfficeFlag } from "./invocation.ts";
import { basename, dirname, join, relative } from "node:path";

import type { DesiredProject } from "../desired.ts";
import { installPanel, locate } from "../../packages/opencode/panels.ts";
import { OfficeError } from "../office.ts";
import { contributedAssets, validateAssets } from "../../packages/opencode/assets.ts";

const panelSource = Effect.fnUntraced(function* (project: DesiredProject, name: string) {
  const resolved = project.gather.inventory.installed.find(item => item.entry.name === name);
  if (resolved === undefined) {
    return yield* new OfficeError({ message: `the office selects no package ${name}` });
  }

  if (resolved.kind !== "local") {
    return yield* new OfficeError({ message: `${name} is a ${resolved.kind} package; office gui dev works on the office's own packages, in packages/<name>/` });
  }
  const panel = contributedAssets(project.gather.entries).get(name)?.panel;
  if (!panel) {
    return yield* new OfficeError({ message: `${name} has no panel registered with opencode.panels.add` });
  }
  return { dir: resolved.dir, file: panel };
});

/** Whether `path`, inside the package folder `dir`, is where it says: no folder on the way is a link elsewhere. */
const direct = Effect.fnUntraced(function* (dir: string, path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* Effect.all([fs.realPath(path), fs.realPath(dir)]).pipe(
    Effect.map(([real, root]) => real === join(root, relative(dir, path))),
    Effect.orElseSucceed(() => false),
  );
});

/**
 * The folder the bundle is built into, made when missing and refused when it, or a folder on the
 * way, leads elsewhere: then the watched writes wouldn't be the package's.
 */
const watchedFolder = Effect.fnUntraced(function* (dir: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const folder = dirname(join(dir, file));
  let existing = folder;

  while (!(yield* present(existing))) {
    existing = dirname(existing);
  }

  if (!(yield* direct(dir, existing))) {
    return yield* new OfficeError({ message: `${relative(dir, folder) || "."}: the panel's folder leads outside the package through a link; build it inside the package` });
  }
  yield* fs.makeDirectory(folder, { recursive: true });

  if (!(yield* direct(dir, folder))) {
    return yield* new OfficeError({ message: `${relative(dir, folder)}: the panel's folder leads outside the package through a link; build it inside the package` });
  }

  return folder;
});

/** Whether anything is at `path`, a link that leads nowhere included. */
const present = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.lstat(path).pipe(Effect.as(true), Effect.orElseSucceed(() => false)));

/** Completes when Ctrl+C reaches this process, while the scope lasts; the process keeps running. */
const interrupted = Effect.gen(function* () {
  const signal = yield* Deferred.make<void>();

  const stop = () => {
    Deferred.doneUnsafe(signal, Exit.void);
  };

  yield* Effect.acquireRelease(Effect.sync(() => process.once("SIGINT", stop)), () => Effect.sync(() => process.off("SIGINT", stop)));

  // @effect-diagnostics-next-line returnEffectInGen:off -- succeeds with the wait, which the caller runs later
  return Deferred.await(signal);
});

export const guiDev = Effect.fn("gui.dev")(function* (project: DesiredProject, name: string) {
  const { office } = project;
  const fs = yield* FileSystem.FileSystem;
  const source = yield* panelSource(project, name);
  const bundle = join(source.dir, source.file);

  const where = yield* locate();

  if (where.kind === "unreachable") {
    return yield* new OfficeError({ message: `can't install panels: ${where.reason}` });
  }

  const panel = { name, bundle };
  let installed: string | undefined;

  // A build removes its output as well as writing it: nothing there is no new bundle. What is
  // there must still be the registered, regular file inside the package before it is copied.
  const install = Effect.gen(function* () {
    yield* watchedFolder(source.dir, source.file);

    if (!(yield* present(bundle))) {
      return;
    }
    yield* validateAssets(office.dir, source.dir, { panel: source.file });
    const content = yield* fs.readFile(bundle);
    const hash = yield* Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, content)).pipe(Effect.provide(Digest.layerWebCrypto));

    // A build writes the file more than once; an empty or unchanged file isn't a new bundle.
    if (content.length === 0 || hash === installed) {
      return;
    }

    installed = hash;

    for (const line of yield* installPanel(where.machine, office, panel)) {
      yield* Console.log(`${new Date(yield* Clock.currentTimeMillis).toLocaleTimeString()} ${changeText(line)}`);
    }
  });

  // The build may replace the file rather than write it, so its folder is watched. Builds empty
  // that folder but keep it.
  const folder = yield* watchedFolder(source.dir, source.file);

  yield* install;

  // Ctrl+C stops watching, and the command ends as it does when it is done.
  yield* Effect.scoped(Effect.gen(function* () {
    const stop = yield* interrupted;
    const ready = yield* Deferred.make<void>();

    const watch = fs.watch(folder, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) }).pipe(
      Stream.filter((event) => event.path === basename(bundle)),
      Stream.runForEach(() => install),
    );

    const announce = Deferred.await(ready).pipe(Effect.andThen(Console.log(`watching ${relative(office.dir, bundle)}; build the panel with the package's own script. Ctrl-C stops.`)));

    yield* Effect.all([watch, announce], { concurrency: "unbounded", discard: true }).pipe(Effect.raceFirst(stop));
  }));
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

const devCommand = Command.make("dev", { name: Argument.String("package") }, ({ name }) => Effect.gen(function* () {
  yield* guiDev(yield* commandProject, name);
})).pipe(Command.withDescription("install a local package's panel on the desktop app's machine each time its build writes the bundle"));

export const guiCommand = Command.make("gui").pipe(
  Command.withDescription("package panels in the OpenCode desktop app"),
  Command.withSubcommands([devCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
