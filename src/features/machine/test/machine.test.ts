import { expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { machineFixture, makeMachineUnit as makeOffice, machineOffice as readOffice, machineUnitReport as report, syncMachineUnit as sync, write } from "../../../../test/support/machine.fixture.ts";
import { applyHooks } from "../../../loader/publication/publish.ts";
import { OfficeError } from "../../../office.ts";
import { syncMachine } from "../owned-files.ts";
import { release } from "../../../commands/launcher/release.ts";
import { readUnit, unitPackage, writeUnit } from "../../../../test/support/typed-unit.ts";
import { machineReconciliation, machineUse } from "../plan.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { claim, grantConsent, readMachine, serviceEnvironment } from "../record.ts";
import { capturingLog, failureOf, run } from "../../../../test/support/effect.ts";

const fixture = machineFixture();
const links = () => (existsSync(fixture.confD) ? readdirSync(fixture.confD).sort() : []);

test("a registry provider alone does not need a machine; projecting a machine mise file does", async () => {
  const { office: root } = fixture;
  writeUnit(root);
  write(join(root, "office.ts"), `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    export default Office.define({ name: "notes" }, Effect.gen(function* () {
      yield* Office.MiseIntegration();
    }));
  `);
  const { office, gather } = await readUnit(root);
  expect(await run(machineUse(office, gather))).toBe("none");
  write(join(root, "machine.mise.toml"), '[tools]\njq = "1.8.0"\n');
  expect(await run(machineUse(office, gather))).toBe("wanted");
});

test("a registry asking for the host environment needs it only once an entry is added to it", async () => {
  const { office: root } = fixture;
  const board = 'Registry.define({ id: "board", schema: Schema.Struct({ name: Schema.String }), hostEnvironment: true })';
  const imports = 'import { Registry } from "@office/core/sdk";';
  writeUnit(root);
  unitPackage(root, "board", `{ setup: ctx => ctx.registry(${board}) }`, imports);
  unitPackage(root, "pinner", `{ setup: ctx => ${board}.add(ctx, { name: "pin" }) }`, imports, ["board"]);
  const office = (selected: string) => {
    delete require.cache[join(root, "office.ts")];
    write(join(root, "office.ts"), `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    import Board from "./packages/board/index.ts";
    import Pinner from "./packages/pinner/index.ts";
    export default Office.define({ name: "notes" }, Effect.gen(function* () { ${selected} }));
  `);
  };

  office("yield* Board();");
  const alone = await readUnit(root);
  expect(alone.gather.hostEnvironment).toBe(false);
  expect(await run(machineUse(alone.office, alone.gather))).toBe("none");

  office("yield* Board(); yield* Pinner();");
  const added = await readUnit(root);
  expect(added.gather.hostEnvironment).toBe(true);
  expect(await run(machineUse(added.office, added.gather))).toBe("wanted");
});

test("an empty selection reconciles only its own machine record", async () => {
  const { office: dir } = fixture;
  const notes = join(fixture.dir, "notes");
  writeUnit(notes);
  write(join(notes, "office.ts"), `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    export default Office.define({ name: "t" }, Effect.void);
  `);
  const { office, gather } = await readUnit(notes);
  expect(await run(machineUse(office, gather))).toBe("none");

  makeOffice(dir);
  await run(grantConsent(await readOffice(dir), ""));
  await sync(dir);
  const paths = (await run(readMachine()))?.files.map(file => file.path) ?? [];
  expect(paths).toContain(hostFolders().envFile);
  expect(paths).toContain(join(fixture.confD, "office-t-1-demo.toml"));
  expect(await run(machineUse(office, gather))).toBe("none");

  const emptied = { ...office, dir };
  expect(await run(machineUse(emptied, gather))).toBe("claimed");
  await run(applyHooks(emptied, gather, [], new Set(), new Map()));
  expect((await run(readMachine()))?.files).toEqual([]);
  expect(paths.filter(existsSync)).toEqual([]);
});

test("without consent, sync writes nothing outside the office and says what to run; check fails, as the office's tools apply nowhere", async () => {
  const { office, dir, confD } = fixture;

  makeOffice(office);

  const changes = await sync(office);

  expect(changes).toContain(`not linking machine.mise.toml and .office/mise/ into ${confD} or writing ${join(dir, "data/env.sh")} yet, so the office's tools apply nowhere: office writes outside its folder only once you agree; run office setup (unattended: office setup --manage-machine)`);
  expect(existsSync(join(dir, "data"))).toBe(false);
  expect(existsSync(confD)).toBe(false);
  expect(await run(readMachine())).toBeUndefined();
  expect(await report(office)).toEqual([{ ok: false, name: "machine", detail: expect.stringContaining(`no consent for this office to manage this machine, so machine.mise.toml and the packages' setup in .office/mise/ apply nowhere and ${join(dir, "data/env.sh")} isn't written; run office setup`) }]);
});

test("office sync --release-machine removes everything and the consent, keeping a file changed by hand", async () => {
  const { office, confD } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(office);
  unlinkSync(join(confD, "office-t-1-demo.toml"));
  writeFileSync(join(confD, "office-t-1-demo.toml"), "# mine now\n");

  const first: Array<string> = [];

  expect((await failureOf(capturingLog(release(office), first))).message).toContain("Unresolved machine files remain");
  expect(first).toContain(`FAILED to remove ${confD}/office-t-1-demo.toml: it changed since office wrote it, so it stays; delete it yourself`);
  expect(links()).toEqual(["office-t-1-demo.toml"]);
  expect((await run(readMachine()))?.files.map((file) => file.path)).toEqual([join(confD, "office-t-1-demo.toml")]);

  rmSync(join(confD, "office-t-1-demo.toml"));

  const second: Array<string> = [];

  await run(capturingLog(release(office), second));
  expect(second).toEqual(["office t no longer manages this machine"]);
  expect(await run(readMachine())).toBeUndefined();
  expect(await sync(office)).toEqual(expect.arrayContaining([expect.stringMatching(/^not linking/)]));
  expect(links()).toEqual([]);
});

test("a second office is refused, naming the one that manages the machine", async () => {
  const { office, dir } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(office);

  const other = join(dir, "other");

  makeOffice(other, { name: "u" });

  expect(await failureOf(grantConsent(await readOffice(other), ""))).toBeInstanceOf(OfficeError);
  expect(await sync(other)).toEqual(expect.arrayContaining([expect.stringContaining(`FAILED to link this office's tools on the machine: this machine is managed by office t in ${office}`)]));
  expect(await report(other)).toEqual([{ ok: false, name: "machine", detail: expect.stringContaining("managed by office t") }]);
  expect(links()).toEqual(["office-t-1-demo.toml", "office-t-2-machine.toml"]);

  // A copy of the same office beside it is another office too.
  const copy = join(dir, "copy");

  makeOffice(copy);

  expect((await run(claim(await readOffice(copy)))).kind).toBe("other");
});

test("a broken owner program cannot transfer consent to a same-name copy", async () => {
  const { office, dir } = fixture;
  makeOffice(office);
  const original = await readOffice(office);
  await run(grantConsent(original, ""));
  writeFileSync(join(office, "office.ts"), 'throw new Error("broken")');
  const copy = { ...original, dir: join(dir, "copy") };
  expect((await run(claim(copy))).kind).toBe("other");
  renameSync(office, copy.dir);
  expect(await run(claim(copy))).toMatchObject({ kind: "ours", movedFrom: office });
});

test("an office that moved takes its record along and relinks its tools", async () => {
  const { office, dir, confD } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(office);

  const moved = join(dir, "moved");

  renameSync(office, moved);

  expect((await report(moved)).map((line) => [line.ok, line.detail.split(";")[0]])).toEqual([
    [false, `the record names ${office}, where this office was`],
    [false, `dangling: ${join(office, ".office/mise/demo.toml")} is gone, so mise skips it silently`],
    [false, `dangling: ${join(office, "machine.mise.toml")} is gone, so mise skips it silently`],
    [true, "written: the office's environment file"],
  ]);

  const changes = await sync(moved);

  expect(changes).toContain(`office t moved from ${office}; ${join(dir, "record/machine.json")} now names ${moved}`);
  expect(changes).toContain(`relinked ${confD}/office-t-1-demo.toml to .office/mise/demo.toml (package demo)`);
  expect(readlinkSync(join(confD, "office-t-2-machine.toml"))).toBe(join(moved, "machine.mise.toml"));
  expect((await run(readMachine()))?.office).toEqual({ name: "t", dir: moved });
  expect((await report(moved)).every((line) => line.ok === true)).toBe(true);
});

test("a service can load only the verified environment of the office that installed it", async () => {
  const { office: dir } = fixture;

  makeOffice(dir);
  const { office, gather } = await readUnit(dir);
  const record = hostFolders().machineRecord;
  const file = hostFolders().envFile;

  write(file, "echo foreign");
  expect(await run(serviceEnvironment(office))).toBe("");
  await run(grantConsent(office, ""));
  expect(statSync(record).mode & 0o777).toBe(0o600);
  expect((await failureOf(serviceEnvironment(office))).message).toContain("unrecorded");
  rmSync(file);
  await run(syncMachine(office, await run(machineReconciliation), gather));
  expect(await run(serviceEnvironment(office))).toContain("export MISE_MINIMUM_RELEASE_AGE=");
  expect(await run(serviceEnvironment({ ...office, dir: join(dir, "other") }))).toBe("");

  for (const path of [record, file]) {
    chmodSync(path, 0o660);
    expect((await failureOf(serviceEnvironment(office))).message).toContain("permission");
    chmodSync(path, 0o600);
    renameSync(path, `${path}.saved`);
    symlinkSync(`${path}.saved`, path);
    expect((await failureOf(serviceEnvironment(office))).message).toContain("symlinks");
    renameSync(`${path}.saved`, path);
  }

  const original = readFileSync(record, "utf8");

  writeFileSync(record, "broken record");
  expect((await failureOf(serviceEnvironment(office))).message).toContain("not JSON");
  writeFileSync(record, original.replaceAll(/"sha256": "[a-f0-9]{64}"/g, `"sha256": "${"0".repeat(64)}"`));
  expect((await failureOf(serviceEnvironment(office))).message).toContain("changed");
  writeFileSync(record, original);
  writeFileSync(file, "echo replaced");
  expect((await failureOf(serviceEnvironment(office))).message).toContain("changed");
});
