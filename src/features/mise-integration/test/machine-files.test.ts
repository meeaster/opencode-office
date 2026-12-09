import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { machineFixture, makeOffice, reportMachine as report } from "../../../../test/support/machine.fixture.ts";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { readConfig } from "../../../office.ts";
import { grantConsent, readMachine } from "../../machine/record.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";

const fixture = machineFixture();
const links = () => (existsSync(fixture.confD) ? readdirSync(fixture.confD).sort() : []);

test("with consent, sync links the package fragment before the owner's machine.toml, records them, and a second sync changes nothing", async () => {
  const { office, dir, confD } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));

  const changes = await sync(await readOffice(office));

  expect(changes).toContain(`linked ${confD}/office-t-1-demo.toml to .office/mise/demo.toml (package demo), so its setup applies in every folder on this machine`);
  expect(changes).toContain(`linked ${confD}/office-t-2-machine.toml to machine.toml (the office's own), so its tools apply in every folder on this machine`);
  expect(links()).toEqual(["office-t-1-demo.toml", "office-t-1-opencode.toml", "office-t-2-machine.toml"]);
  expect(readlinkSync(join(confD, "office-t-2-machine.toml"))).toBe(join(office, "machine.toml"));
  // The office package has tools only, so no fragment of its own.
  expect(existsSync(join(office, ".office/mise/office.toml"))).toBe(false);
  expect(await run(readMachine())).toEqual({
    office: { name: "t", dir: office },
    consented: expect.any(String),
    files: [
      { kind: "link", path: join(confD, "office-t-1-demo.toml"), package: "demo", target: join(office, ".office/mise/demo.toml") },
      { kind: "link", path: join(confD, "office-t-1-opencode.toml"), package: "opencode", target: join(office, ".office/mise/opencode.toml") },
      { kind: "link", path: join(confD, "office-t-2-machine.toml"), package: null, target: join(office, "machine.toml") },
      { kind: "file", path: join(dir, "data/env.sh"), package: null, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), contributions: [] },
    ],
  });
  expect(await sync(await readOffice(office))).toEqual([expect.stringContaining("not selecting releases of tool core:bun yet: Socket Firewall is off")]);
  expect((await report(office)).map((line) => line.ok)).toEqual([true, true, true, true, true]);
});

test("removing a package removes its link", async () => {
  const { office, confD } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  await sync(await readOffice(office));
  makeOffice(office, { packages: "" });

  expect(await sync(await readOffice(office))).toContain(`removed ${confD}/office-t-1-demo.toml, as package demo no longer has a fragment`);
  expect(links()).toEqual(["office-t-1-opencode.toml", "office-t-2-machine.toml"]);
  expect((await run(readMachine()))?.files.map((file) => file.package)).toEqual(["opencode", null, null]);
});

test("sync never replaces a path the record doesn't list, and check reports dangling and hand-edited links", async () => {
  const { office, dir, confD } = fixture;

  makeOffice(office);
  await run(grantConsent(await readOffice(office), ""));
  mkdirSync(confD, { recursive: true });
  writeFileSync(join(confD, "office-t-1-demo.toml"), "# someone else's\n");

  expect(await sync(await readOffice(office))).toContain(`FAILED to link .office/mise/demo.toml (package demo): ${confD}/office-t-1-demo.toml exists and ${join(dir, "record/machine.json")} doesn't list it, so office leaves it; move it away and run office sync`);
  expect(readFileSync(join(confD, "office-t-1-demo.toml"), "utf8")).toBe("# someone else's\n");
  expect((await report(office)).find((line) => line.name.endsWith("office-t-1-demo.toml"))?.detail).toStartWith("exists but isn't in the record");

  rmSync(join(confD, "office-t-1-demo.toml"));
  await sync(await readOffice(office));

  // Hand-edited: the link points somewhere else. Dangling: its target is gone.
  unlinkSync(join(confD, "office-t-1-demo.toml"));
  symlinkSync(join(dir, "elsewhere.toml"), join(confD, "office-t-1-demo.toml"));
  rmSync(join(office, "machine.toml"));

  const lines = await report(office);

  expect(lines.find((line) => line.name.endsWith("office-t-1-demo.toml"))).toEqual({ ok: false, name: `machine ${confD}/office-t-1-demo.toml`, detail: `changed since office wrote it to ${join(office, ".office/mise/demo.toml")}; office leaves it: delete it, then office sync` });
  expect(lines.find((line) => line.name.endsWith("office-t-2-machine.toml"))?.detail).toStartWith(`dangling: ${join(office, "machine.toml")} is gone, so mise skips it silently; office sync removes it`);

  const changes = await sync(await readOffice(office));

  expect(changes).toContain(`removed ${confD}/office-t-2-machine.toml, as machine.toml is gone`);
  expect(changes).toEqual(expect.arrayContaining([expect.stringMatching(/^FAILED to link .office\/mise\/demo.toml \(package demo\): .* changed since office wrote it/)]));
  expect(lstatSync(join(confD, "office-t-1-demo.toml")).isSymbolicLink() && readlinkSync(join(confD, "office-t-1-demo.toml"))).toBe(join(dir, "elsewhere.toml"));
});

test("machine, config and mise are reserved package names", async () => {
  const { office } = fixture;

  for (const name of ["machine", "config", "mise"]) {
    makeOffice(office, { packages: `packages:\n  - name: ${name}\n` });

    expect((await failureOf(readConfig(office))).message).toContain("is reserved: machine.toml at the office root is the office's own machine-wide mise file, and mise would load .office/mise/config.toml or mise.toml by itself");
  }
});
