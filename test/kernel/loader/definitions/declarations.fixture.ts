import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect, Schema } from "effect";

import { loadSelection } from "../../../../sdk/selection.ts";
import { typedInventory } from "../../../../src/loader/definitions/inventory.ts";
import { registerPackages } from "../../../../src/loader/definitions/registration.ts";
import { loadOffice } from "../../../../src/office.ts";
import { OfficeConfig } from "../../../../src/schema.ts";
import { run } from "../../../support/effect.ts";
import { unitMise, unitProject, writeUnit } from "../../../support/typed-unit.ts";
import type { UnitPackage } from "../../../support/typed-unit.ts";

export function declarations() {
  const home = mkdtempSync(join(tmpdir(), "declarations-"));
  const dir = join(home, "studio");
  mkdirSync(dir);
  function write(path: string, text: string) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    delete require.cache[file];
  }
  function pkg(id: string, definition: string, imports = "", integrations: Record<string, string> = {}) {
    write(`packages/${id}/index.ts`, `
      import { Console, Effect, FileSystem, Schema } from "effect";
      import { ChildProcess, ChildProcessSpawner } from "effect/process";
      import { Package, PackageError, Registry } from "@office/core/sdk";
      ${imports}
      export default Package.declare(import.meta.url, ${JSON.stringify({ id, description: id, integrations })}, Package.define(${definition}));
    `);
  }
  function select(...packages: Array<UnitPackage>) {
    writeUnit(dir, { packages });
  }
  const gather = unitProject(dir).pipe(Effect.provide(unitMise(dir)));

  // Registration tests need the admitted inventory before setup has run.
  async function inventory() {
    const selected = await loadSelection(() => import(join(dir, "office.ts")), dir);
    const packages = selected.packages.map(({ id, input }) => ({ name: id, settings: input }));
    const office = await run(loadOffice(dir, Schema.decodeUnknownSync(OfficeConfig)({ ...selected.identity, packages })));
    const { inventory } = await run(typedInventory(office, selected.packages, [
      { name: "@office/core", folder: resolve(import.meta.dir, "../../../.."), commit: "a".repeat(40) },
      { name: "@test/local", folder: join(dir, "packages") },
    ]));
    return inventory;
  }
  async function register() {
    const failures: Array<{ name: string; cause: unknown }> = [];
    const setUp = await run(registerPackages({ dir, state: join(home, "state") }, await inventory(), (name, cause) => failures.push({ name, cause })));
    return { setUp, failures };
  }
  return { dir, write, pkg, select, gather, inventory, register,
    [Symbol.dispose]: () => rmSync(home, { recursive: true, force: true }) };
}
