// `office gui dev <package>`: while a local package's panel is being built, installs its bundle on
// the desktop app's machine each time the build writes it, so the app reloads the panel within
// seconds. Building is the package's own script (such as a `vite build --watch` in its gui/).
import { changeText } from "../lib/change.ts";
import { Clock, Console, Deferred, Effect, Exit, FileSystem, Stream } from "effect";
import { Argument, Command } from "effect/cli";
import * as Digest from "effect/crypto/Digest";
import { commandOffice, inReader, OfficeFlag } from "./invocation.ts";
import { basename, dirname, join, relative } from "node:path";

import { installPanel, locate } from "../features/opencode/desktop.ts";
import { resolvePackages } from "../loader/sources/selection.ts";
import { loadOffice, OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import { validateAssets } from "../features/opencode/assets.ts";
import { declarationBinding } from "../features/opencode/delivery.ts";
import { readDeclarations } from "../features/opencode/declarations.ts";

/** The bundle the last sync applied for the package's panel, read from that record: no package code runs. */
const panelSource = Effect.fnUntraced(function* (office: Office, name: string) {
  const resolved = (yield* resolvePackages(office, name)).packages[0];

  if (resolved === undefined) {
    return yield* new OfficeError({ message: `office.yaml lists no package ${name}` });
  }

  if (resolved.kind !== "local") {
    return yield* new OfficeError({ message: `${name} is a ${resolved.kind} package; office gui dev works on the office's own packages, in packages/<name>/` });
  }
  const declared = (yield* readDeclarations(office)).get(name);

  if (declared?.state !== "declared" || !declared.paths.panel) {
    return yield* new OfficeError({ message: `${name} has no desktop panel registered with opencode.panels.add at the last sync; register one and run office sync --packages` });
  }

  if (declared.binding !== (yield* declarationBinding(resolved))) {
    return yield* new OfficeError({ message: `${name}'s settings or source changed since the last sync; run office sync --packages` });
  }

  return { dir: resolved.dir, file: declared.paths.panel };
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

export const guiDev = Effect.fn("gui.dev")(function* (office: Office, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* panelSource(office, name);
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
    const current = yield* panelSource(yield* loadOffice(office.dir), name);

    if (current.dir !== source.dir || current.file !== source.file) {
      return yield* new OfficeError({ message: "panel registration changed; restart office gui dev for the new source" });
    }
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

const devCommand = Command.make("dev", { name: Argument.String("package") }, ({ name }) => inReader(Effect.gen(function* () {
  const office = yield* commandOffice;

  yield* guiDev(office, name);
}))).pipe(Command.withDescription("install a local package's panel on the desktop app's machine each time its build writes the bundle"));

export const guiCommand = Command.make("gui").pipe(
  Command.withDescription("package panels in the OpenCode desktop app"),
  Command.withSubcommands([devCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
