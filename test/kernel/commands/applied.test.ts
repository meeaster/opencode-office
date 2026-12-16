import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import type { AppliedCommand } from "../../../sdk/index.ts";
import { appliedCapabilities } from "../../../src/commands/applied.ts";
import { dispatchGathered } from "../../../src/direct-commands.ts";
import { machineData } from "../../../src/office.ts";
import { failureOf, run } from "../../support/effect.ts";
import { readUnit, unitMise, unitPackage, unitProject, writeUnit } from "../../support/typed-unit.ts";

let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "office-applied-"));
  root = join(home, "office");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const imports = 'import { FileSystem } from "effect"; import { whoami } from "../board/handles.ts";';

/** A command of package `id` that writes what each capability it uses answers. */
function asker(id: string, uses: string) {
  unitPackage(root, id, `{ commands: { "${id} ask": { summary: "Ask", run: ({ applied, office }) => Effect.gen(function* () {
    const answers = [${uses}];
    yield* (yield* FileSystem.FileSystem).writeFileString(office.dir + "/${id}.json", JSON.stringify(answers));
  }) } } }`, imports);
}

test("applied.use runs the provider's own capability with its inputs, naming the dispatched command's package as the caller", async () => {
  writeUnit(root, {
    minimal: true,
    identity: { name: "t", state: join(home, "state"), git: { name: "Office Bot", email: "bot@example.com" } },
    packages: [{ name: "board", settings: { label: "cork" } }, "desk", "shelf", "stray"],
  });
  unitPackage(root, "board", `{
    settings: Schema.Struct({ label: Schema.String }),
    applied: [Applied.provide(whoami, ({ caller, machineData, settings, office, machine }, arg) => Effect.succeed(JSON.stringify({ caller, machineData, label: settings.label, git: office.git, consented: machine.consented, arg })))],
  }`, 'import { Applied } from "@office/core/sdk"; import { whoami } from "./handles.ts";');
  writeFileSync(join(root, "packages/board/handles.ts"), `
    import { Applied } from "@office/core/sdk";
    export const whoami = Applied.define<string, string>({ id: "board.whoami" });
  `);
  // Neither a look-alike with the provider's id nor a write to the shared handle runs anything but the provider's code.
  asker("desk", 'Reflect.set(whoami, "run", () => Effect.succeed("replaced")) ? "writable" : yield* applied.use(whoami, "hello"), yield* applied.use({ id: "board.whoami", run: () => Effect.succeed("forged") }, "again")');
  asker("shelf", 'yield* applied.use(whoami, "hi")');
  unitPackage(root, "stray", '{ commands: { "stray ask": { summary: "Ask", result: ({ applied }) => applied.use({ id: "absent.thing", run: () => Effect.succeed("forged") }, 1) } } }');

  const { office, gather } = await readUnit(root);
  // The public handle holds its id and nothing to call.
  const { whoami } = await import(join(root, "packages/board/handles.ts"));
  expect(Object.isFrozen(whoami)).toBe(true);
  expect(Reflect.ownKeys(whoami)).toEqual(["id"]);
  const use = await run(appliedCapabilities(office, gather));
  const refuse = () => Effect.die("not in this test");
  const applied = (owner: string): AppliedCommand => ({ installedSfw: refuse, use: use(owner) });
  const ask = (words: Array<string>) => run(dispatchGathered(office, gather, words, Effect.void, applied));
  const answer = (caller: string, arg: string) => JSON.stringify({ caller, machineData: machineData(office, "board"), label: "cork", git: { name: "Office Bot", email: "bot@example.com" }, consented: false, arg });

  await ask(["desk", "ask"]);
  expect(JSON.parse(readFileSync(join(root, "desk.json"), "utf8"))).toEqual([answer("desk", "hello"), answer("desk", "again")]);
  await ask(["shelf", "ask"]);
  expect(JSON.parse(readFileSync(join(root, "shelf.json"), "utf8"))).toEqual([answer("shelf", "hi")]);
  expect((await failureOf(dispatchGathered(office, gather, ["stray", "ask"], Effect.void, applied))).message).toContain("no selected package provides applied capability absent.thing");
});

test("a package can list a capability only under its own name", async () => {
  writeUnit(root, { minimal: true, identity: { name: "t", state: join(home, "state") }, packages: ["rogue"] });
  unitPackage(root, "rogue", '{ applied: [Applied.provide(Applied.define({ id: "board.whoami" }), () => Effect.succeed("stolen"))] }', 'import { Applied } from "@office/core/sdk";');
  const failure = await failureOf(unitProject(root).pipe(Effect.provide(unitMise(root))));
  expect(failure.message).toContain('applied[0].id: "board.whoami" must be rogue or start with rogue. and a kebab-case name');
});
