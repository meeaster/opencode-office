import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect, Layer } from "effect";
import type { OfficeIdentity } from "../../sdk/selection.ts";
import type { Standard } from "../../packages/standard.ts";
import { pin } from "../../src/commands/pin.ts";
import type { DesiredProject } from "../../src/desired.ts";
import { changeText } from "../../src/lib/change.ts";
import { sha256 } from "../../src/lib/hash.ts";
import type { Installation } from "../../src/project/receipt.ts";
import { gatherProject } from "../../src/typed-gather.ts";
import { fingerprint } from "../../src/typed-publication/inputs.ts";
import { publishProject } from "../../src/commands/publication.ts";
import { fakeGitHubReleases } from "./github-releases.ts";
import { run } from "./effect.ts";
import { fakeMise, pinnedWorld } from "./mise.ts";

const core = resolve(import.meta.dir, "../..");
export type UnitPackage = string | { name: string; settings: object };

/** Cron and the package that runs its timers, which it requires, in a selection program that imports `Office` from @office/core. */
export const officeCron = "yield* Office.Cron(); yield* Office.Systemd();";

/** The packages `officeCron` selects, in its order. */
export const officeCronIds = ["cron", "systemd"];
type Options = {
  identity?: OfficeIdentity;
  minimal?: boolean;
  standard?: Parameters<typeof Standard>[0];
  packages?: ReadonlyArray<UnitPackage>;
  imports?: string;
  program?: string;
};

function moduleFile(path: string, source: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  // A new CLI invocation would import the edited module in a fresh process.
  delete require.cache[path];
}

export function unitPackage(root: string, id: string, definition: string, imports = "", requires: Array<string> = []) {
  delete require.cache[join(root, "office.ts")];
  moduleFile(join(root, "packages", id, "index.ts"), `
    import { Effect, Schema } from "effect";
    import { Package, PackageError } from "@office/core/sdk";
    ${imports}
    export default Package.declare(import.meta.url, ${JSON.stringify({ id, description: id, requires })}, Package.define(${definition}));
  `);
}

export function writeUnit(root: string, { identity = { name: "t", state: join(dirname(root), "state") }, standard = {}, minimal = false, packages = [], imports = "", program = "" }: Options = {}) {
  const modules = join(root, "node_modules");
  mkdirSync(join(modules, "@office"), { recursive: true });
  if (!existsSync(join(modules, "@office/core"))) {
    symlinkSync(core, join(modules, "@office/core"));
  }
  if (!existsSync(join(modules, "effect"))) {
    symlinkSync(join(core, "node_modules/effect"), join(modules, "effect"));
  }
  const locals = packages.map(item => typeof item === "string" ? { name: item, settings: undefined } : item);
  moduleFile(join(root, "office.ts"), `
    import { Effect, Layer } from "effect";
    import { Office } from "@office/core";
    import { Standard } from "@office/core/standard";
    ${imports}
    ${locals.map(({ name }, i) => `import Local${i} from "./packages/${name}/index.ts";`).join("\n")}
    export default Office.define(${JSON.stringify(identity)}, Effect.gen(function* () {
      ${minimal ? `yield* Office.Tools(${JSON.stringify(standard.tools ?? {})});
      yield* Office.MiseIntegration(); yield* Office.Workspace();
      yield* Office.Seeds(); ${officeCron} yield* Office.Secrets();` : `yield* Standard(${JSON.stringify(standard)});`}
      ${locals.map(({ settings }, i) => `yield* Local${i}(${JSON.stringify(settings) ?? ""});`).join("\n")}
      ${program}
    }));
  `);
}

export function writeToolUnit(root: string, options: Options = {}) {
  unitPackage(root, "runtime", '{ setup: ctx => tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" }) }',
    'import { tools } from "@office/core/tools/handles";', ["tools"]);
  writeUnit(root, { ...options, minimal: true, packages: [...(options.packages ?? []), "runtime"] });
}

export const unitProject = Effect.fn("test.unitProject")(function* (root: string, minimumReleaseAgeHours: number = 72) {
  const metadata = { version: "1.0.0", peers: {}, manifest: sha256("manifest") };
  const installation: Installation = {
    root, graph: sha256("installed"), minimumReleaseAgeHours, coreRevision: "a".repeat(40),
    collections: [
      { ...metadata, name: "@office/core", folder: core, commit: "a".repeat(40) },
      { ...metadata, name: "@test/local", folder: join(root, "packages") },
    ],
  };
  const fingerprintBefore = yield* fingerprint(root);
  const project = yield* gatherProject(installation);
  return { ...project, installation, fingerprintBefore, inspectionBefore: undefined } satisfies DesiredProject;
});

export const publishUnit = Effect.fn("test.publishUnit")(function* (root: string, packagesOnly: boolean = true) {
  const project = yield* unitProject(root);
  yield* pin(project.office);
  const changes = yield* publishProject(project, project.fingerprintBefore, { packagesOnly });
  return changes.map(changeText);
});

export { hostEnvironment } from "../../src/features/machine/host-env.ts";

export const unitMise = (root: string) => fakeMise(pinnedWorld(join(root, "office.ts"))).layer;
export const readUnit = (root: string) => run(unitProject(root).pipe(Effect.provide(unitMise(root))));
export const syncUnit = (root: string) => run(publishUnit(root).pipe(Effect.provide(Layer.merge(unitMise(root), fakeGitHubReleases().layer))));
