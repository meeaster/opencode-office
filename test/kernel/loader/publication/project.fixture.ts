import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ConfigProvider, Effect } from "effect";

import { pin } from "../../../../src/commands/pin.ts";
import type { DesiredProject } from "../../../../src/desired.ts";
import { sha256 } from "../../../../src/lib/hash.ts";
import type { Installation } from "../../../../src/project/receipt.ts";
import { gatherProject } from "../../../../src/typed-gather.ts";
import { fingerprint } from "../../../../src/typed-publication/inputs.ts";
import { publishProject } from "../../../../src/commands/publication.ts";
import { readCompleted } from "../../../../src/typed-publication/record.ts";
import { git } from "../../../support/git.ts";
import { fakeMise, pinnedWorld } from "../../../support/mise.ts";
import { sharedToolsLock } from "../../../support/test-package.ts";

const core = resolve(import.meta.dir, "../../../..");

export function project(program = "yield* Demo();", options = "", imports = "") {
  const home = mkdtempSync(join(tmpdir(), "loader-"));
  const root = join(home, "studio");
  const path = (file: string) => join(root, file);
  const read = (file: string) => readFileSync(path(file), "utf8");
  function write(file: string, text: string) {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), text);
  }
  mkdirSync(path("node_modules/@office"), { recursive: true });
  symlinkSync(core, path("node_modules/@office/core"));
  symlinkSync(join(core, "node_modules/effect"), path("node_modules/effect"));
  git(["init", "-q"], root);
  write("office.lock", sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  write("office.ts", `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    import { Standard } from "@office/core/standard";
    import { Demo } from "./packages/local/demo/index.ts";
    import { existsSync } from "node:fs";
    ${imports}
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      yield* Standard(${options});
      ${program}
    }));
  `);
  function demo(fields = "", metadata = "") {
    write("packages/local/demo/index.ts", `
      import { Effect, Schema } from "effect";
      import { Package } from "@office/core/sdk";
      import { opencode } from "@office/core/opencode/handles";
      import { appendFileSync, existsSync } from "node:fs";
      export const Demo = Package.declare(import.meta.url, {
        id: "demo", description: "Example", ${metadata}
      }, Package.define({ ${fields} }));
    `);
  }
  demo();
  const target = { version: "1.0.0", peers: {}, manifest: sha256("manifest") };
  const coreRevision = "a".repeat(40);
  const installation: Installation = {
    root, graph: sha256("graph"), minimumReleaseAgeHours: 72, coreRevision,
    collections: [
      { ...target, name: "@office/core", folder: core, commit: coreRevision },
      { ...target, name: "@test/local", folder: path("packages/local") },
    ],
  };
  const config = ConfigProvider.fromEnv({ env: { HOME: home, XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data") } });
  function isolated<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return effect.pipe(
      Effect.provide(fakeMise(pinnedWorld(path("office.ts"))).layer),
      Effect.provideService(ConfigProvider.ConfigProvider, config),
    );
  }
  const gather = isolated(gatherProject(installation));
  const candidate = isolated(Effect.gen(function* () {
    const fingerprintBefore = yield* fingerprint(root);
    const admitted = yield* gather;
    yield* pin(admitted.office);
    return { ...admitted, installation, fingerprintBefore, inspectionBefore: undefined } satisfies DesiredProject;
  }));
  const publish = (desired: DesiredProject, packagesOnly = true) => isolated(publishProject(desired, desired.fingerprintBefore, { packagesOnly }));
  const sync = Effect.flatMap(candidate, desired => publish(desired));
  const current = isolated(readCompleted(root));
  return { root, path, read, write, demo, gather, candidate, publish, sync, current, isolated,
    [Symbol.dispose]: () => rmSync(home, { recursive: true, force: true }) };
}
