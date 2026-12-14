import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { machineFixture, machineOffice as readOffice, write, syncMachineUnit } from "../../../../test/support/machine.fixture.ts";
import { unitMise, unitPackage, unitProject, writeUnit } from "../../../../test/support/typed-unit.ts";
import { sharedToolsLock } from "../../../../test/support/test-package.ts";
import { fakeMise } from "../../../../test/support/mise.ts";
import { machineReport, releaseMachine } from "../../machine/owned-files.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { machineReconciliation } from "../../machine/plan.ts";
import { grantConsent, readMachine } from "../../machine/record.ts";
import { installSfw } from "../firewall.ts";
import { hostWrappers, wrappedCommands } from "../sfw.ts";
import { sfwLink } from "../tools-root.ts";
import { expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { Effect } from "effect";

const fixture = machineFixture({ scratchHome: true });
const sfwLine = (version: string) => `[tools]\n"github:SocketDev/sfw-free" = "${version}"\n`;

function makeOffice(office: string, { firewall = true, version = "1.16.1" } = {}) {
  writeUnit(office, { packages: ["demo"] });
  unitPackage(office, "demo", "{}");
  write(join(office, "machine.mise.toml"), firewall ? sfwLine(version) : "[tools]\n");
  if (!existsSync(join(office, "office.lock"))) {
    write(join(office, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  }
}

const data = () => join(fixture.dir, "data");

test("with the firewall on, sync writes the wrappers and the environment file and records each; until mise installs sfw the wrappers refuse", async () => {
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

  // Until mise installs it, the wrappers refuse rather than download unchecked.
  const refused = Bun.spawnSync(["sh", "-c", "npm --version"], { env: { PATH: `${hostWrappers(hostFolders())}:/usr/bin:/bin` } });

  expect(refused.exitCode).toBe(127);
  expect(refused.stderr.toString()).toStartWith(`office: Socket Firewall is not installed at ${sfwLink(hostFolders())}`);
});

/** office up's Socket Firewall step, with a mise that installs sfw-free where `installs` says. */
function up(office: string) {
  const installs = join(fixture.dir, "installs");
  const installed: Record<string, Record<string, Record<string, string>>> = {};
  const mise = fakeMise({ executable: join(fixture.dir, "mise"), installed }, {
    installHost: (_program, specs) => Effect.sync(() => {
      for (const spec of specs) {
        const version = spec.slice(spec.lastIndexOf("@") + 1);
        const path = join(installs, version, "sfw-free");
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
        installed["github:SocketDev/sfw-free"] = { ...installed["github:SocketDev/sfw-free"], [version]: { "sfw-free": path } };
      }
    }),
  });
  const step = Effect.gen(function* () {
    return yield* installSfw(yield* Effect.promise(() => readOffice(office)));
  }).pipe(Effect.provide(mise.layer));

  return { step, mise, path: (version: string) => join(installs, version, "sfw-free") };
}

test("office up has mise install the machine file's sfw on its own and points the wrappers' link at it; a bumped line moves the link", async () => {
  const { office } = fixture;

  makeOffice(office);
  const sfw = up(office);

  // Without consent, nothing is installed.
  expect(await run(sfw.step)).toEqual(["office: Socket Firewall isn't installed: office writes outside its folder only once you agree; run office setup (unattended: office setup --manage-machine), then office sync and office up"]);
  expect(sfw.mise.asked("installHost")).toEqual([]);

  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);

  expect(await run(sfw.step)).toEqual([`office: Socket Firewall 1.16.1, installed by mise from machine.mise.toml, now runs from ${sfwLink(hostFolders())}`]);
  expect(sfw.mise.asked("installHost").map(call => call.args)).toEqual([[{ argv: [join(fixture.dir, "mise")] }, ["github:SocketDev/sfw-free@1.16.1"]]]);
  expect(readlinkSync(sfwLink(hostFolders()))).toBe(sfw.path("1.16.1"));
  expect(await run(sfw.step)).toEqual([]);

  // The wrappers now run downloads through it.
  const allowed = Bun.spawnSync(["sh", "-c", "npm --version"], { env: { PATH: `${hostWrappers(hostFolders())}:/usr/bin:/bin` } });
  expect(allowed.stderr.toString()).not.toContain("Socket Firewall is not installed");

  makeOffice(office, { version: "1.16.2" });
  expect(await run(sfw.step)).toEqual([`office: Socket Firewall 1.16.2, installed by mise from machine.mise.toml, now runs from ${sfwLink(hostFolders())}`]);
  expect(readlinkSync(sfwLink(hostFolders()))).toBe(sfw.path("1.16.2"));

  write(join(office, "machine.mise.toml"), '[tools]\n"github:SocketDev/sfw-free" = { minimum_release_age = "0d" }\n');
  expectOfficeError(await failureOf(sfw.step), "machine.mise.toml's github:SocketDev/sfw-free line gives no version");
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

test("turning the firewall off in machine.mise.toml removes the wrappers and rewrites the environment file; releasing the machine removes the rest", async () => {
  const { office } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await syncMachineUnit(office);
  makeOffice(office, { firewall: false });

  const changes = await syncMachineUnit(office);

  expect(changes).toContain(`removed ${join(hostWrappers(hostFolders()), "npm")}, as machine.mise.toml turns Socket Firewall off`);
  expect(changes).toContain(`rewrote ${hostFolders().envFile}, the office's environment file`);
  expect(existsSync(join(data(), "sfw"))).toBe(false);
  expect(readFileSync(hostFolders().envFile, "utf8")).not.toContain(hostWrappers(hostFolders()));
  // OpenCode still contributes its install fragment, and machine.mise.toml is linked.
  expect((await run(readMachine()))?.files.map((file) => file.path)).toEqual([join(fixture.confD, "office-t-1-opencode.toml"), join(fixture.confD, "office-t-2-machine.mise.toml"), hostFolders().envFile]);

  makeOffice(office, { firewall: true });
  await syncMachineUnit(office);

  expect(await run(releaseMachine(await readOffice(office), await run(machineReconciliation)))).toEqual(expect.arrayContaining([`removed ${join(hostWrappers(hostFolders()), "npm")}, as office sync --release-machine asked`, expect.stringMatching(/^office t no longer manages this machine/)]));
  expect(existsSync(join(data(), "sfw"))).toBe(false);
  expect(existsSync(hostFolders().envFile)).toBe(false);
  expect(await run(readMachine())).toBeUndefined();
});