// What office asks of mise, in office's terms. Which mise runs is data each operation takes: an
// absolute path, or a `Program` (the office's Socket Firewall in front of it, for what downloads);
// office's attestation of that mise (src/features/tools/registry.ts, host.ts) stays above this
// service. So does where it runs: an operation of the host's installs reads no config, one of a
// folder's pins reads that folder's, and an isolated one gets an `Isolation`, the folders that are
// the only config, data and trust that run of mise sees. The live layer builds each command line,
// environment and parse (live.ts, loaded on the first operation); methods need nothing.
import { Context, Effect, FileSystem, Layer, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";

import type { MiseOperations, MiseServices } from "./data.ts";

export { type BootstrapResource, firstError, type Isolation, lastLines, MiseFailed, type MiseOperations, type MiseServices, MiseUnreadable, miseWarnings, type OutdatedRow, type PlannedTool, type Program, type ToolRegistry, type Variables } from "./data.ts";

export class Mise extends Context.Service<Mise, MiseOperations>()("office/Mise") {
  static readonly layer = Layer.effect(Mise, Effect.gen(function* () {
    // Only these, never the context the layer was built in: a captured tracer span or reference would replace the caller's.
    const services: Context.Context<MiseServices> = Context.make(ChildProcessSpawner.ChildProcessSpawner, yield* ChildProcessSpawner.ChildProcessSpawner).pipe(
      Context.add(FileSystem.FileSystem, yield* FileSystem.FileSystem),
      Context.add(Path.Path, yield* Path.Path),
    );
    // Every command builds this layer: the live code loads on the first operation, so a command that runs no mise pays for none.
    const live = yield* Effect.cached(Effect.promise(() => import("./live.ts")).pipe(Effect.flatMap(module => module.make(services))));
    const on = <A, E>(name: string, use: (mise: MiseOperations) => Effect.Effect<A, E>) => Effect.flatMap(live, use).pipe(Effect.withSpan(`Mise.${name}`));

    return Mise.of({
      executable: on("executable", mise => mise.executable),
      version: path => on("version", mise => mise.version(path)),
      registry: path => on("registry", mise => mise.registry(path)),
      resolve: (path, dir, command) => on("resolve", mise => mise.resolve(path, dir, command)),
      sysroot: (path, dir) => on("sysroot", mise => mise.sysroot(path, dir)),
      installed: (path, tool) => on("installed", mise => mise.installed(path, tool)),
      installedExecutable: (path, tool, version, command) => on("installedExecutable", mise => mise.installedExecutable(path, tool, version, command)),
      installHost: (program, specs) => on("installHost", mise => mise.installHost(program, specs)),
      trust: (path, config) => on("trust", mise => mise.trust(path, config)),
      installConfig: (program, dir) => on("installConfig", mise => mise.installConfig(program, dir)),
      outdated: (path, dir, pins, age) => on("outdated", mise => mise.outdated(path, dir, pins, age)),
      latest: (path, dir, spec, age) => on("latest", mise => mise.latest(path, dir, spec, age)),
      install: (program, dir, specs) => on("install", mise => mise.install(program, dir, specs)),
      lock: (path, dir) => on("lock", mise => mise.lock(path, dir)),
      listsRelease: (program, isolation, tool, version) => on("listsRelease", mise => mise.listsRelease(program, isolation, tool, version)),
      plan: (program, isolation, age, tools) => on("plan", mise => mise.plan(program, isolation, age, tools)),
      installExact: (program, isolation, tool, version) => on("installExact", mise => mise.installExact(program, isolation, tool, version)),
      where: (program, isolation, spec) => on("where", mise => mise.where(program, isolation, spec)),
      toolExecutable: (program, isolation, spec, name) => on("toolExecutable", mise => mise.toolExecutable(program, isolation, spec, name)),
      taskSource: (program, isolation, task) => on("taskSource", mise => mise.taskSource(program, isolation, task)),
      runTask: (program, isolation, task) => on("runTask", mise => mise.runTask(program, isolation, task)),
      bootstrapPlan: (path, files) => on("bootstrapPlan", mise => mise.bootstrapPlan(path, files)),
      bootstrap: (path, files) => on("bootstrap", mise => mise.bootstrap(path, files)),
    });
  }));
}
