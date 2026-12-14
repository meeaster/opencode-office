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
const { main } = await import("../../../src/project-cli.ts");
const handoff = mode && mode !== "fixture-launch-direct" ? {
  protocol: mode === "fixture-launch-skew" ? 2 : 1,
  installation: mode === "fixture-launch-other" ? { ...installation, root: checkout } : installation,
} : undefined;
process.exitCode = await main({ dir, args, launcherRevision: "b".repeat(40) }, handoff);
