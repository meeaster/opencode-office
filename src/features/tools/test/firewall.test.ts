import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { machineFixture, machineOffice as readOffice, machineUnitReport as report, write, syncMachineUnit } from "../../../../test/support/machine.fixture.ts";
import { unitMise, unitPackage, unitProject, writeUnit } from "../../../../test/support/typed-unit.ts";
import { sharedToolsLock } from "../../../../test/support/test-package.ts";
import { sha256 } from "../../../lib/hash.ts";
import { defaultPins } from "../../../versions.ts";
import { hostPlatform } from "../runtime-pins.ts";
import { machineReport, releaseMachine } from "../../machine/owned-files.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { machineReconciliation } from "../../machine/plan.ts";
import { grantConsent, readMachine } from "../../machine/record.ts";
import { installSfw } from "../firewall.ts";
import { hostWrappers, wrappedCommands } from "../sfw.ts";
import { expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { OfficeError } from "../../../office.ts";

const fixture = machineFixture({ scratchHome: true });
function makeOffice(office: string, { firewall = true } = {}) {
  writeUnit(office, { packages: ["demo"], standard: { tools: { sfw: { track: "release", enabled: firewall } } } });
  unitPackage(office, "demo", "{}");
  if (!existsSync(join(office, "office.lock"))) {
    write(join(office, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  }
}

const data = () => join(fixture.dir, "data");
const sfwPath = () => join(data(), "sfw/sfw");

test.skipIf(hostPlatform() === undefined)("with the firewall on, sync writes the wrappers and the environment file, records each, and says sfw comes with office up", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));

  const changes = await syncMachineUnit(office);

  expect(changes).toContain(`wrote ${join(data(), "env.sh")}, the office's environment file; source it from your shell's startup file (office setup prints the line)`);
  expect(changes).toContain(`wrote ${join(data(), "sfw/package-manager.sh")}, the Socket Firewall wrapper script`);
  expect(changes).toContain(`linked ${join(data(), "sfw/bin/npm")} to the Socket Firewall wrapper for npm`);
  expect(changes).toContain(`Socket Firewall itself isn't installed yet, so the wrappers refuse to run downloads: office up installs sfw ${defaultPins.sfw.version}`);

  for (const command of wrappedCommands) {
    expect(lstatSync(join(hostWrappers(hostFolders()), command)).isSymbolicLink()).toBe(true);
  }

  const env = readFileSync(hostFolders().envFile, "utf8");

  expect(env).toContain(`__office_path '${hostWrappers(hostFolders())}'`);
  expect(env).toContain("export NPM_CONFIG_MIN_RELEASE_AGE='3'");
  expect(await syncMachineUnit(office)).toEqual([]);

  // Until office up installs it, the wrappers refuse rather than download unchecked.
  const refused = Bun.spawnSync(["sh", "-c", "npm --version"], { env: { PATH: `${hostWrappers(hostFolders())}:/usr/bin:/bin` } });

  expect(refused.exitCode).toBe(127);
  expect(refused.stderr.toString()).toStartWith(`office: Socket Firewall is not installed at ${sfwPath()}`);
  expect((await report(office)).find((line) => line.name === `machine ${sfwPath()}`)).toEqual({ ok: false, name: `machine ${sfwPath()}`, detail: `not installed; office up installs sfw ${defaultPins.sfw.version}, and until then the wrappers refuse to run downloads` });
});

/** A fake sfw, and a pin whose digest on every platform is its SHA-256. */
function fakeSfw(version: string) {
  const bytes = new TextEncoder().encode(`#!/bin/sh\necho "Socket Firewall Free, version ${version}"\n`);
  const digest = `sha256:${sha256(bytes)}`;

  return { bytes, pin: { version, digest, platforms: { "linux-x64": digest, "linux-arm64": digest, "darwin-x64": digest, "darwin-arm64": digest } } };
}

/** installSfw with every download answering `bytes`, each URL asked for added to `urls`. */
async function install(office: string, pin: typeof defaultPins.sfw, bytes: Uint8Array, urls: Array<string> = []) {
  const client = HttpClient.make((request) => Effect.sync(() => {
    urls.push(request.url);

    return HttpClientResponse.fromWeb(request, new Response(bytes));
  }));

  return installSfw(await readOffice(office), pin).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient, client)));
}

test("office up installs sfw checked against the lock, records it, and leaves it on the next run", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);

  const { bytes, pin } = fakeSfw(defaultPins.sfw.version);
  const urls: Array<string> = [];

  // A download that doesn't match office.lock installs nothing.
  const mismatched = await failureOf(await install(office, defaultPins.sfw, bytes, urls));

  expect(mismatched).toBeInstanceOf(OfficeError);
  expect(mismatched.message).toContain("doesn't match office.lock's SHA-256; nothing was installed");
  expect(existsSync(sfwPath())).toBe(false);
  expect(existsSync(`${sfwPath()}.new`)).toBe(false);

  expect(await run(await install(office, pin, bytes, urls))).toEqual([`office: installed Socket Firewall ${pin.version} in ${sfwPath()}, checked against office.lock`]);
  expect(urls.at(-1)).toStartWith(`https://github.com/SocketDev/sfw-free/releases/download/v${pin.version}/sfw-free-`);
  expect((await run(readMachine()))?.files.find((file) => file.path === sfwPath())).toEqual({ kind: "file", path: sfwPath(), package: null, sha256: pin.digest.replace("sha256:", "") });
  expect(await run(await install(office, pin, bytes, urls))).toEqual([]);
  expect(await syncMachineUnit(office)).toEqual([]);
});

test.skipIf(hostPlatform() === undefined)("while a package doesn't load, check still checks each recorded file against the record, and sfw against office.lock", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);
  const { bytes, pin } = fakeSfw(defaultPins.sfw.version);
  await run(await install(office, pin, bytes));
  const config = await readOffice(office);
  unitPackage(office, "demo", '{setup: () => Effect.fail(new PackageError({message: "broken setup"}))}');
  const script = join(data(), "sfw/package-manager.sh");
  rmSync(hostFolders().envFile);
  write(script, "# edited\n");
  rmSync(sfwPath());
  expectOfficeError(await failureOf(unitProject(office).pipe(Effect.provide(unitMise(office)))), "broken setup");
  // As office check passes it: no claims while the gathering is incomplete.
  const lines = await run(machineReport(config, await run(machineReconciliation), undefined));
  const line = (path: string) => lines.find((entry) => entry.name === `machine ${path}`);

  expect(line(hostFolders().envFile)).toEqual({ ok: false, name: `machine ${hostFolders().envFile}`, detail: "missing since office wrote it; office sync settles it once every package loads" });
  expect(line(script)?.detail).toBe("changed since office wrote it; office leaves it: delete it, then office sync");
  expect(line(sfwPath())?.detail).toBe(`missing, so the wrappers refuse to run downloads; office up installs sfw ${defaultPins.sfw.version}`);
  expect(line(join(hostWrappers(hostFolders()), "npm"))).toEqual({ ok: true, name: `machine ${join(hostWrappers(hostFolders()), "npm")}`, detail: `links to ${join(data(), "sfw/package-manager.sh")}, as office wrote it` });
});

test("turning the firewall off removes sfw and its wrappers and rewrites the environment file; releasing the machine removes the rest", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);

  const { bytes, pin } = fakeSfw("1.16.0");

  await run(await install(office, pin, bytes));
  makeOffice(office, { firewall: false });

  const changes = await syncMachineUnit(office);

  expect(changes).toContain(`removed ${sfwPath()}, as office.ts turns Socket Firewall off`);
  expect(changes).toContain(`removed ${join(hostWrappers(hostFolders()), "npm")}, as office.ts turns Socket Firewall off`);
  expect(changes).toContain(`rewrote ${hostFolders().envFile}, the office's environment file`);
  expect(existsSync(join(data(), "sfw"))).toBe(false);
  expect(readFileSync(hostFolders().envFile, "utf8")).not.toContain(hostWrappers(hostFolders()));
  // OpenCode still contributes its install fragment.
  expect((await run(readMachine()))?.files.map((file) => file.path)).toEqual([join(fixture.confD, "office-t-1-opencode.toml"), hostFolders().envFile]);

  makeOffice(office, { firewall: true });
  await syncMachineUnit(office);
  await run(await install(office, pin, bytes));

  expect(await run(releaseMachine(await readOffice(office), await run(machineReconciliation)))).toEqual(expect.arrayContaining([`removed ${sfwPath()}, as office sync --release-machine asked`, expect.stringMatching(/^office t no longer manages this machine/)]));
  expect(existsSync(join(data(), "sfw"))).toBe(false);
  expect(existsSync(hostFolders().envFile)).toBe(false);
  expect(await run(readMachine())).toBeUndefined();
});
