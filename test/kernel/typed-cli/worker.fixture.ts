import { resolve } from "node:path";
import { Effect } from "effect";

const [, , dir, ...args] = process.argv;
const checkout = resolve(import.meta.dir, "../../..");
const coreRevision = "a".repeat(40);
const target = { version: "1.0.0", peers: {}, manifest: "d".repeat(64) };
const installation = {
  root: dir, graph: "c".repeat(64), minimumReleaseAgeHours: 72, coreRevision,
  collections: [
    { ...target, name: "@office/core", folder: checkout, commit: coreRevision },
    { ...target, name: "@test/note", folder: resolve(dir, "packages/note") },
  ],
};
const mode = args[0]?.startsWith("fixture-launch-") ? args.shift() : undefined;

// Supply only the installation boundary. The real evaluator imports the owner's program,
// Standard and a workspace package in this single-use process.
Bun.plugin({
  name: "fixture-installation",
  setup(build) {
    build.module(resolve(checkout, "src/project/receipt.ts"), () => ({
      loader: "object",
      exports: {
        privateRecordPath: (root: string, kind: string) => Effect.succeed(resolve(root, "../state", kind, "record.json")),
        readReceipt: () => Effect.die("unexpected installation receipt read"),
        verifyInstallation: () => mode ? Effect.die("installation verification attempted") : Effect.succeed(installation),
      },
    }));
  },
});
if (args[0] === "fixture-record") {
  const { cliLayer } = await import("../../../src/lib/services.ts");
  const { evaluateDesired, desiredObservation } = await import("../../../src/desired.ts");
  const { beginApplication, completeApplication } = await import("../../../src/typed-publication/record.ts");
  const { stagePackages } = await import("../../../src/typed-publication/stage.ts");
  const { writeSynced } = await import("../../../src/inspection.ts");
  const { checkApplication } = await import("../../../src/commands/check/project.ts");
  const { mkdirSync, renameSync } = await import("node:fs");
  await Effect.runPromise(Effect.gen(function* () {
    const project = yield* evaluateDesired(dir, true);
    const { office, gather } = project;
    const folder = resolve(dir, ".office/candidate");
    mkdirSync(folder, { recursive: true });
    const staged = yield* stagePackages(office, gather.packages, folder);
    const pending = yield* beginApplication({ ...project, staged, fingerprint: project.fingerprintBefore });
    if (args[1] === "complete") {
      renameSync(resolve(folder, "packages"), resolve(dir, ".office/packages"));
      yield* completeApplication(pending);
      const { fingerprint, packages, jobs } = yield* desiredObservation(project);
      yield* writeSynced(dir, {
        fingerprint, packages, jobs, name: office.name, socketFirewall: office.socketFirewall,
        minimumReleaseAge: office.tools.minimumReleaseAge, phase: "complete", fullSync: "skipped", warnings: 0,
      });
      yield* checkApplication(project);
    }
  }).pipe(Effect.provide(cliLayer)));
  process.exit(0);
}
const { main } = await import("../../../src/project-cli.ts");
const handoff = mode && mode !== "fixture-launch-direct" ? {
  protocol: mode === "fixture-launch-skew" ? 2 : 1,
  installation: mode === "fixture-launch-other" ? { ...installation, root: checkout } : installation,
} : undefined;
process.exitCode = await main({ dir, args, launcherRevision: "b".repeat(40) }, handoff);
