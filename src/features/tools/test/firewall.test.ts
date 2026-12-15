import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { machineFixture, machineOffice as readOffice, write, syncMachineUnit } from "../../../../test/support/machine.fixture.ts";
import { unitMise, unitPackage, unitProject, writeUnit } from "../../../../test/support/typed-unit.ts";
import { sharedToolsLock } from "../../../../test/support/test-package.ts";
import { sha256 } from "../../../lib/hash.ts";
import { behindSfwVariable } from "../../../lib/env.ts";
import { defaultPins } from "../../../versions.ts";
import { hostPlatform, writeApplied } from "../runtime-pins.ts";
import { machineReport, releaseMachine } from "../../machine/owned-files.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { machineReconciliation } from "../../machine/plan.ts";
import { grantConsent, readMachine } from "../../machine/record.ts";
import { installSfw, miseInstallCommand, sfwState, verifiedAppliedSfw } from "../firewall.ts";
import { hostWrappers, wrappedCommands } from "../sfw.ts";
import { managedSfwPath } from "../tools-root.ts";
import { expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

const fixture = machineFixture({ scratchHome: true });
function makeOffice(office: string, { firewall = true } = {}) {
  writeUnit(office, { packages: ["demo"], standard: { tools: { sfw: { track: "release", enabled: firewall } } } });
  unitPackage(office, "demo", "{}");
  if (!existsSync(join(office, "office.lock"))) {
    write(join(office, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  }
}

const data = () => join(fixture.dir, "data");
const sfwPath = () => managedSfwPath(hostFolders());

test("with the firewall on, sync writes the wrappers and the environment file and records each; until sfw is installed the wrappers and mise installs refuse", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));

  const changes = await syncMachineUnit(office);

  expect(changes).toContain(`wrote ${join(data(), "env.sh")}, the office's environment file; source it from your shell's startup file (office setup prints the line)`);
  expect(changes).toContain(`wrote ${join(data(), "sfw/package-manager.sh")}, the Socket Firewall wrapper script`);
  expect(changes).toContain(`linked ${join(data(), "sfw/bin/npm")} to the Socket Firewall wrapper for npm`);

  for (const command of wrappedCommands) {
    expect(lstatSync(join(hostWrappers(hostFolders()), command)).isSymbolicLink()).toBe(true);
  }

  const env = readFileSync(hostFolders().envFile, "utf8");

  expect(env).toContain(`__office_path '${hostWrappers(hostFolders())}'`);
  expect(env).toContain("export NPM_CONFIG_MIN_RELEASE_AGE='3'");
  expect(await syncMachineUnit(office)).toEqual([]);

  // Until sfw is installed, the wrappers and office's mise installs refuse rather than download unchecked.
  const refused = Bun.spawnSync(["sh", "-c", "npm --version"], { env: { PATH: `${hostWrappers(hostFolders())}:/usr/bin:/bin` } });

  expectOfficeError(await failureOf(verifiedAppliedSfw(await readOffice(office))), "disabled or missing");
  expect(refused.exitCode).toBe(127);
  expect(refused.stderr.toString()).toStartWith(`office: Socket Firewall is not installed at ${sfwPath()}`);
  expectOfficeError(await failureOf(miseInstallCommand(await readOffice(office), "/bin/mise")), `Socket Firewall isn't installed at ${sfwPath()}, so mise installs nothing unscreened`);
  expect(await run(sfwState(await readOffice(office)))).toEqual({ ok: false, detail: `sfw isn't installed at ${sfwPath()}, so the wrappers refuse to run downloads; office up installs sfw ${defaultPins.sfw.version}` });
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

test.skipIf(hostPlatform() === undefined)("office up installs sfw checked against the lock, leaves it on the next run, and mise installs then run behind it", async () => {
  const { office } = fixture;

  makeOffice(office);
  const { bytes, pin } = fakeSfw(defaultPins.sfw.version);
  const urls: Array<string> = [];

  // Without consent, nothing is installed.
  expect(await run(await install(office, pin, bytes, urls))).toEqual([`office: Socket Firewall ${pin.version} isn't installed: office writes outside its folder only once you agree; run office setup (unattended: office setup --manage-machine), then office sync and office up`]);
  expect(urls).toEqual([]);

  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);

  // A download that doesn't match office.lock installs nothing.
  expectOfficeError(await failureOf(await install(office, defaultPins.sfw, bytes, urls)), "doesn't match the SHA-256 the office pins for it; nothing was installed");
  expect(existsSync(sfwPath())).toBe(false);

  expect(await run(await install(office, pin, bytes, urls))).toEqual([`office: installed Socket Firewall ${pin.version} in ${sfwPath()}, checked against office.lock`]);
  expect(urls.at(-1)).toStartWith(`https://github.com/SocketDev/sfw-free/releases/download/v${pin.version}/sfw-free-`);
  expect(await run(await install(office, pin, bytes, urls))).toEqual([]);
  expect(await syncMachineUnit(office)).toEqual([]);
  expect((await run(miseInstallCommand(await readOffice(office), "/bin/mise"))).argv).toEqual([sfwPath(), "/bin/mise"]);

  const synced = await readOffice(office);
  expectOfficeError(await failureOf(verifiedAppliedSfw(synced)), "does not match an applied");
  await run(writeApplied(synced, { ...defaultPins, sfw: pin }));
  expect(await run(verifiedAppliedSfw(synced))).toBe(sfwPath());

  // A newer pin replaces it; check names the copy that isn't the applied one.
  const newer = fakeSfw("1.17.0");
  expect(await run(await install(office, newer.pin, newer.bytes, urls))).toEqual([`office: installed Socket Firewall 1.17.0 in ${sfwPath()}, checked against office.lock`]);
  expectOfficeError(await failureOf(verifiedAppliedSfw(synced)), "does not match an applied");
  expect(await run(sfwState(await readOffice(office)))).toEqual({ ok: false, detail: `${sfwPath()} isn't the sfw ${defaultPins.sfw.version} office applies; office up installs it` });
});

test("with the firewall off in office.ts, mise installs run mise itself and office up installs no sfw", async () => {
  const { office } = fixture;

  makeOffice(office, { firewall: false });
  await run(grantConsent(await readOffice(office), ""));
  const { bytes, pin } = fakeSfw(defaultPins.sfw.version);
  const urls: Array<string> = [];

  expect(await run(miseInstallCommand(await readOffice(office), "/bin/mise"))).toEqual({ argv: ["/bin/mise"] });
  expect(await run(await install(office, pin, bytes, urls))).toEqual([]);
  expect(urls).toEqual([]);

  // Behind the wrappers already, mise runs alone.
  mkdirSync(dirname(sfwPath()), { recursive: true });
  writeFileSync(sfwPath(), "#!/bin/sh\n", { mode: 0o755 });
  expectOfficeError(await failureOf(verifiedAppliedSfw(await readOffice(office))), "disabled or missing");
  makeOffice(office);
  const behind = await run(miseInstallCommand(await readOffice(office), "/bin/mise").pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { [behindSfwVariable]: "1", HOME: hostFolders().home, OFFICE_MACHINE_DIR: data() } }))));
  expect(behind.argv).toEqual(["/bin/mise"]);
});

test("while a package doesn't load, check still checks each recorded file against the record", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);
  const config = await readOffice(office);
  unitPackage(office, "demo", '{setup: () => Effect.fail(new PackageError({message: "broken setup"}))}');
  const script = join(data(), "sfw/package-manager.sh");
  rmSync(hostFolders().envFile);
  write(script, "# edited\n");
  expectOfficeError(await failureOf(unitProject(office).pipe(Effect.provide(unitMise(office)))), "broken setup");
  // As office check passes it: no claims while the gathering is incomplete.
  const lines = await run(machineReport(config, await run(machineReconciliation), undefined));
  const line = (path: string) => lines.find((entry) => entry.name === `machine ${path}`);

  expect(line(hostFolders().envFile)).toEqual({ ok: false, name: `machine ${hostFolders().envFile}`, detail: "missing since office wrote it; office sync settles it once every package loads" });
  expect(line(script)?.detail).toBe("changed since office wrote it; office leaves it: delete it, then office sync");
  expect(line(join(hostWrappers(hostFolders()), "npm"))).toEqual({ ok: true, name: `machine ${join(hostWrappers(hostFolders()), "npm")}`, detail: `links to ${join(data(), "sfw/package-manager.sh")}, as office wrote it` });
});

test("turning the firewall off in office.ts removes the wrappers and rewrites the environment file; releasing the machine removes the rest and leaves the launcher's sfw", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);
  mkdirSync(dirname(sfwPath()), { recursive: true });
  writeFileSync(sfwPath(), "#!/bin/sh\n", { mode: 0o755 });
  makeOffice(office, { firewall: false });

  const changes = await syncMachineUnit(office);

  expect(changes).toContain(`removed ${join(hostWrappers(hostFolders()), "npm")}, as office.ts turns Socket Firewall off`);
  expect(changes).toContain(`rewrote ${hostFolders().envFile}, the office's environment file`);
  expect(existsSync(join(data(), "sfw"))).toBe(false);
  expect(readFileSync(hostFolders().envFile, "utf8")).not.toContain(hostWrappers(hostFolders()));
  // OpenCode still contributes its install fragment.
  expect((await run(readMachine()))?.files.map((file) => file.path)).toEqual([join(fixture.confD, "office-t-1-opencode.toml"), hostFolders().envFile]);

  makeOffice(office, { firewall: true });
  await syncMachineUnit(office);

  expect(await run(releaseMachine(await readOffice(office), await run(machineReconciliation)))).toEqual(expect.arrayContaining([`removed ${join(hostWrappers(hostFolders()), "npm")}, as office sync --release-machine asked`, expect.stringMatching(/^office t no longer manages this machine/)]));
  expect(existsSync(join(data(), "sfw"))).toBe(false);
  expect(existsSync(hostFolders().envFile)).toBe(false);
  expect(await run(readMachine())).toBeUndefined();
  expect(existsSync(sfwPath())).toBe(true);
});