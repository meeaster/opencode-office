import { expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { machineFixture, makeOffice, reportMachine as report, write } from "../../../../test/support/machine.fixture.ts";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { changeText } from "../../../lib/change.ts";
import { OfficeError } from "../../../office.ts";
import { releaseMachine, syncMachine } from "../owned-files.ts";
import { machineReconciliation } from "../plan.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { claim, grantConsent, readMachine, serviceEnvironment } from "../record.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";
import { Effect } from "effect";
import type { Office } from "../../../office.ts";

const releaseWith = (config: Office) => Effect.flatMap(machineReconciliation, hooks => releaseMachine(config, hooks));

const fixture = machineFixture();
const links = () => (existsSync(fixture.confD) ? readdirSync(fixture.confD).sort() : []);

test("without consent, sync writes nothing outside the office and says what to run; check fails, as the office's tools apply nowhere", async () => {
  const { office, dir, confD } = fixture;

  makeOffice(office);

  const changes = await sync(await readOffice(office));

  expect(changes).toContain(`not linking machine.toml and .office/mise/ into ${confD} or writing ${join(dir, "data/env.sh")} yet, so the office's tools apply nowhere: office writes outside its folder only once you agree; run office setup (unattended: office setup --manage-machine)`);
  expect(existsSync(join(dir, "data"))).toBe(false);
  expect(existsSync(confD)).toBe(false);
  expect(await run(readMachine())).toBeUndefined();
  expect(await report(office)).toEqual([{ ok: false, name: "machine", detail: expect.stringContaining(`no consent for this office to manage this machine, so machine.toml and the packages' setup in .office/mise/ apply nowhere and ${join(dir, "data/env.sh")} isn't written; run office setup`) }]);
});

test("office sync --release-machine removes everything and the consent, keeping a file changed by hand", async () => {
  const { office, confD } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(await readOffice(office));
  unlinkSync(join(confD, "office-t-1-demo.toml"));
  writeFileSync(join(confD, "office-t-1-demo.toml"), "# mine now\n");

  const first = (await run(releaseWith(await readOffice(office)))).map(changeText);

  expect(first).toContain(`FAILED to remove ${confD}/office-t-1-demo.toml: it changed since office wrote it, so it stays; delete it yourself`);
  expect(links()).toEqual(["office-t-1-demo.toml"]);
  expect((await run(readMachine()))?.files.map((file) => file.path)).toEqual([join(confD, "office-t-1-demo.toml")]);

  rmSync(join(confD, "office-t-1-demo.toml"));

  expect(await run(releaseWith(await readOffice(office)))).toEqual([expect.stringMatching(/^office t no longer manages this machine/)]);
  expect(await run(readMachine())).toBeUndefined();
  expect(await sync(await readOffice(office))).toEqual(expect.arrayContaining([expect.stringMatching(/^not linking/)]));
  expect(links()).toEqual([]);
});

test("a second office is refused, naming the one that manages the machine", async () => {
  const { office, dir } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(await readOffice(office));

  const other = join(dir, "other");

  makeOffice(other, { name: "u" });

  expect(await failureOf(grantConsent(await readOffice(other), ""))).toBeInstanceOf(OfficeError);
  expect(await sync(await readOffice(other))).toEqual(expect.arrayContaining([expect.stringContaining(`FAILED to link this office's tools on the machine: this machine is managed by office t in ${office}`)]));
  expect(await report(other)).toEqual([{ ok: false, name: "machine", detail: expect.stringContaining("managed by office t") }]);
  expect(links()).toEqual(["office-t-1-demo.toml", "office-t-2-machine.toml"]);

  // A copy of the same office beside it is another office too.
  const copy = join(dir, "copy");

  makeOffice(copy);

  expect((await run(claim(await readOffice(copy)))).kind).toBe("other");
});

test("an office that moved takes its record along and relinks its tools", async () => {
  const { office, dir, confD } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(await readOffice(office));

  const moved = join(dir, "moved");

  renameSync(office, moved);

  expect((await report(moved)).map((line) => [line.ok, line.detail.split(";")[0]])).toEqual([
    [false, `the record names ${office}, where this office was`],
    [false, `dangling: ${join(office, ".office/mise/demo.toml")} is gone, so mise skips it silently`],
    [false, `dangling: ${join(office, "machine.toml")} is gone, so mise skips it silently`],
    [true, "written: the office's environment file"],
  ]);

  const changes = await sync(await readOffice(moved));

  expect(changes).toContain(`office t moved from ${office}; ${join(dir, "record/machine.json")} now names ${moved}`);
  expect(changes).toContain(`relinked ${confD}/office-t-1-demo.toml to .office/mise/demo.toml (package demo)`);
  expect(readlinkSync(join(confD, "office-t-2-machine.toml"))).toBe(join(moved, "machine.toml"));
  expect((await run(readMachine()))?.office).toEqual({ name: "t", dir: moved });
  expect((await report(moved)).every((line) => line.ok === true)).toBe(true);
});

test("a service can load only the verified environment of the office that installed it", async () => {
  const { office: dir } = fixture;

  makeOffice(dir);
  const office = await readOffice(dir);
  const record = hostFolders().machineRecord;
  const file = hostFolders().envFile;

  write(file, "echo foreign");
  expect(await run(serviceEnvironment(office))).toBe("");
  await run(grantConsent(office, ""));
  expect(statSync(record).mode & 0o777).toBe(0o600);
  expect((await failureOf(serviceEnvironment(office))).message).toContain("unrecorded");
  rmSync(file);
  await run(Effect.flatMap(machineReconciliation, hooks => syncMachine(office, hooks, { unread: new Set(), packages: [] })));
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
  writeFileSync(record, original.replace(/"sha256": "[a-f0-9]{64}"/g, `"sha256": "${"0".repeat(64)}"`));
  expect((await failureOf(serviceEnvironment(office))).message).toContain("changed");
  writeFileSync(record, original);
  writeFileSync(file, "echo replaced");
  expect((await failureOf(serviceEnvironment(office))).message).toContain("changed");
});
