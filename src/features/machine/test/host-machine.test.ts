import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect, Predicate } from "effect";

import { machineFixture, makeMachineUnit as makeOffice, syncMachineUnit as sync } from "../../../../test/support/machine.fixture.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { readUnit } from "../../../../test/support/typed-unit.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { sha256 } from "../../../lib/hash.ts";
import { officeCommand } from "../../../tool.ts";
import { projectionPath } from "../../tools/applied.ts";
import { hostWrappers } from "../../tools/sfw.ts";
import { hostMachine } from "../host-machine.ts";
import { grantConsent } from "../record.ts";

const fixture = machineFixture();

test("a package reads consent, the verified environment's digest, and the PATH and variables of an unattended run", async () => {
  const { office: dir } = fixture;
  makeOffice(dir);
  const { office } = await readUnit(dir);
  const folders = hostFolders();

  const before = await run(hostMachine(office));
  expect(before.consented).toBe(false);
  expect(Object.isFrozen(before)).toBe(true);
  expect(await run(before.environmentDigest())).toBe("");
  const { path, environment } = await run(before.unattended());
  expect(path.slice(0, 2)).toEqual([projectionPath(office), folders.miseShims]);
  expect(path).toContain(dirname(officeCommand()));
  expect(path).not.toContain(hostWrappers(folders));
  expect(environment).toContain(`OFFICE_MACHINE_RECORD=${folders.machineRecord}`);
  expect(environment).toContain(`HOME=${folders.home}`);
  expect(environment.some(line => line.startsWith("PATH="))).toBe(false);

  const firewalled = await run(Effect.flatMap(hostMachine({ ...office, socketFirewall: true }), machine => machine.unattended()));
  expect(firewalled.path[0]).toBe(hostWrappers(folders));

  await run(grantConsent(office, ""));
  await sync(dir);
  const after = await run(hostMachine(office));
  expect(after.consented).toBe(true);
  expect(await run(after.environmentDigest())).toBe(sha256(readFileSync(folders.envFile)));

  writeFileSync(folders.envFile, "echo changed");
  const failure = await failureOf(after.environmentDigest());
  expect(Predicate.isTagged(failure, "PackageError")).toBe(true);
  expect(failure.message).toContain("missing, changed or unrecorded");
});
