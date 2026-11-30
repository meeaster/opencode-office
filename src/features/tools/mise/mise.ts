// What office asks of mise, in office's terms. Which mise runs is data each operation takes: an
// absolute path, or a `Program` (the office's Socket Firewall in front of it, for what downloads);
// office's attestation of that mise (src/features/tools/registry.ts, host.ts) stays above this
// service. So does where it runs: an operation of the host's installs reads no config, one of a
// folder's pins reads that folder's, and an isolated one gets an `Isolation`, the folders that are
// the only config, data and trust that run of mise sees. The live layer builds each command line,
// environment and parse (live.ts, loaded on the first operation); methods need nothing.
import { Context, Effect, Layer } from "effect";

import type { MiseOperations, MiseServices } from "./data.ts";

export { type BootstrapResource, firstError, type Isolation, lastLines, MiseFailed, type MiseOperations, type MiseServices, MiseUnreadable, miseWarnings, type OutdatedRow, type PlannedTool, type Program, type ToolRegistry, type Variables } from "./data.ts";

export class Mise extends Context.Service<Mise, MiseOperations>()("office/Mise") {
  static readonly layer = Layer.effect(Mise, Effect.gen(function* () {
    const services = yield* Effect.context<MiseServices>();
    // Every command builds this layer: the live code loads on the first operation, so a command that runs no mise pays for none.
    const live = yield* Effect.cached(Effect.promise(() => import("./live.ts")).pipe(Effect.map(module => module.make(services))));
    const on = <A, E>(use: (mise: MiseOperations) => Effect.Effect<A, E>) => Effect.flatMap(live, use);

    return Mise.of({
      executable: on(mise => mise.executable),
      version: path => on(mise => mise.version(path)),
      registry: path => on(mise => mise.registry(path)),
      resolve: (path, dir, command) => on(mise => mise.resolve(path, dir, command)),
      installed: (path, tool) => on(mise => mise.installed(path, tool)),
      installedExecutable: (path, tool, version, command) => on(mise => mise.installedExecutable(path, tool, version, command)),
      installHost: (program, specs) => on(mise => mise.installHost(program, specs)),
      trust: (path, config) => on(mise => mise.trust(path, config)),
      installConfig: (program, dir) => on(mise => mise.installConfig(program, dir)),
      outdated: (path, dir, pins, age) => on(mise => mise.outdated(path, dir, pins, age)),
      latest: (path, dir, spec, age) => on(mise => mise.latest(path, dir, spec, age)),
      install: (program, dir, specs) => on(mise => mise.install(program, dir, specs)),
      lock: (path, dir) => on(mise => mise.lock(path, dir)),
      listsRelease: (program, isolation, tool, version) => on(mise => mise.listsRelease(program, isolation, tool, version)),
      plan: (program, isolation, age, tools) => on(mise => mise.plan(program, isolation, age, tools)),
      installExact: (program, isolation, tool, version) => on(mise => mise.installExact(program, isolation, tool, version)),
      where: (program, isolation, spec) => on(mise => mise.where(program, isolation, spec)),
      toolExecutable: (program, isolation, spec, name) => on(mise => mise.toolExecutable(program, isolation, spec, name)),
      taskSource: (program, isolation, task) => on(mise => mise.taskSource(program, isolation, task)),
      runTask: (program, isolation, task) => on(mise => mise.runTask(program, isolation, task)),
      bootstrapPlan: (path, files) => on(mise => mise.bootstrapPlan(path, files)),
      bootstrap: (path, files) => on(mise => mise.bootstrap(path, files)),
    });
  }));
}
