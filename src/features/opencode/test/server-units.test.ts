import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostFolders } from "../../../../test/support/machine-folders.ts";

import { host, machineFixture, makeOffice, write } from "../../../../test/support/machine.fixture.ts";
import { fakeManager } from "../../../../test/support/user-units.fixture.ts";
import { down } from "../../../commands/compose.ts";
import { failureOf, runExit, run } from "../../../../test/support/effect.ts";
import { gatherPackages } from "../../../gather.ts";
import { changeText } from "../../../lib/change.ts";
import { releaseMachine, syncMachine } from "../../machine/owned-files.ts";
import { machineReconciliation } from "../../machine/plan.ts";
import { grantConsent, readMachine } from "../../machine/record.ts";
import { unitDir } from "../../../../test/support/machine-folders.ts";
import { serverUnit, serverUnitPath, updatePeer } from "../host-server.ts";
import { matchesServerUnit, writeServerUnit } from "../server-units.ts";
import type { UnitManager } from "../../systemd/user-units.ts";
import { readOffice } from "../../../../test/support/office.ts";

const fixture = machineFixture();

test("the managed server unit goes through the unit writer: consent and a recorded env.sh first, held while it runs, never over a file office didn't write", async () => {
  const { office } = fixture;

  makeOffice(office, { name: "test-server-record", opencode: `${host}  managed: true\n` });

  const config = await readOffice(office);
  const fake = fakeManager();
  const receipt = async () => (await run(readMachine()))?.files.find(file => file.path === plan.path);

  const manager: UnitManager = {
    state: fake.manager.state,
    run: args => Effect.suspend(() => {
      if (args[0] === "daemon-reload") {
        const bytes = readFileSync(plan.path);

        // Read as written, inside the manager's synchronous step.
        const written: { files: { path: string }[] } = JSON.parse(readFileSync(hostFolders().machineRecord, "utf8"));

        expect(written.files.find(file => file.path === plan.path)).toMatchObject({ sha256: createHash("sha256").update(bytes).digest("hex") });
      }

      return fake.manager.run(args);
    }),
  };

  const place = (unit: typeof plan, upgrade = false) => run(writeServerUnit(config, unit, { upgrade, manager }));
  const refused = async (unit: typeof plan, upgrade = false) => (await failureOf(writeServerUnit(config, unit, { upgrade, manager }))).message;

  const plan = {
    unit: serverUnit(config), path: serverUnitPath(hostFolders(), config),
    program: "/path/to/opencode", revision: "test", text: "# managed unit fixture\n", hasSecrets: false,
  };

  expect(await refused(plan)).toContain("requires consent");
  await run(grantConsent(config, ""));
  expect(await refused(plan)).toContain("recorded environment file");
  await run(Effect.flatMap(Effect.zip(machineReconciliation, gatherPackages(config, { machine: true })), ([hooks, packages]) => syncMachine(config, hooks, packages)));
  write(plan.path, "# somebody else's unit\n");
  expect(await refused(plan)).toContain(`${plan.path} exists and office didn't write it`);
  unlinkSync(plan.path);

  expect(await place(plan)).toBe("written");
  expect(fake.calls).toEqual(["daemon-reload"]);
  fake.reset();
  expect(await place(plan, true)).toBe("unchanged");
  expect(fake.calls).toEqual([]);
  expect(await run(matchesServerUnit(config, plan))).toBe("current");

  const programOnly = { ...plan, program: "/different/opencode" };

  expect(await place(programOnly)).toBe("unchanged");
  expect(await receipt()).toMatchObject({ program: programOnly.program });
  expect(fake.calls).toEqual([]);
  expect(readFileSync(plan.path, "utf8")).toBe(plan.text);

  expect(await run(Effect.flatMap(Effect.zip(machineReconciliation, gatherPackages(config, { machine: true })), ([hooks, packages]) => syncMachine(config, hooks, packages)))).toEqual([]);
  expect(await run(matchesServerUnit(config, plan))).toBe("current");

  // A changed definition waits while the unit runs, and --upgrade writes and reloads it; restarting is startServer's.
  const next = { ...plan, revision: "next", text: "# managed unit fixture, next revision\n" };

  await run(fake.manager.run(["start", plan.unit]));
  fake.reset();
  expect(await place(next)).toBe("held");
  expect(fake.calls).toEqual([]);
  expect(readFileSync(plan.path, "utf8")).toBe(plan.text);
  expect(await run(matchesServerUnit(config, next))).toBe("pending");
  expect(await place(next, true)).toBe("written");
  expect(fake.calls).toEqual(["daemon-reload"]);
  expect(await run(matchesServerUnit(config, next))).toBe("current");

  fake.overrides.set(plan.unit, { dropIns: `${plan.path}.d/override.conf` });
  expect(await refused(plan, true)).toContain("has drop-ins");
  fake.overrides.set(plan.unit, { fragment: "/etc/systemd/user/shadow.service" });
  expect(await refused(plan, true)).toContain("is loaded from /etc/systemd/user/shadow.service");
  fake.overrides.clear();

  writeFileSync(plan.path, "# edited\n");
  expect(await run(matchesServerUnit(config, next))).toBe("different");
  expect(await refused(next, true)).toContain("changed since office wrote it");
  expect((await run(Effect.flatMap(machineReconciliation, hooks => releaseMachine(config, hooks)))).map(changeText).join("\n")).toContain(`FAILED to remove ${plan.path}`);
  expect(readFileSync(plan.path, "utf8")).toBe("# edited\n");
  unlinkSync(plan.path);
});

test("down stops managed OpenCode and removes its wanted marker even when it refuses an edited package unit, so the updater leaves it stopped", async () => {
  const { office, dir } = fixture;

  makeOffice(office, { opencode: `${host}  managed: true\n` });
  const config = await readOffice(office);
  const plan = { unit: serverUnit(config), path: serverUnitPath(hostFolders(), config), program: "/path/to/opencode", revision: "test", text: "# managed unit fixture\n", hasSecrets: false };
  const native = "office-t-pkg-demo.greeter.service";
  const edited = "[Service]\nExecStart=/bin/true\n# edited\n";
  const marker = join(config.state, "managed-opencode.wanted");
  const path = process.env.PATH;

  await run(grantConsent(config, ""));
  await run(Effect.flatMap(Effect.zip(machineReconciliation, gatherPackages(config, { machine: true })), ([hooks, packages]) => syncMachine(config, hooks, packages)));
  await run(writeServerUnit(config, plan, { upgrade: false, manager: fakeManager().manager }));
  write(marker, "");
  write(join(config.state, "systemd", `${native}.json`), JSON.stringify({ owner: "demo", sha256: createHash("sha256").update("[Service]\nExecStart=/bin/true\n").digest("hex") }));
  write(join(unitDir(), native), edited);
  write(join(dir, "bin/systemctl"), `#!/bin/sh
echo "$*" >> '${dir}/systemctl.calls'
case "$2 $4" in
  "show --value") echo '${unitDir()}/'"$5";;
  "show "*) printf 'FragmentPath=%s/%s\\nDropInPaths=\\nActiveState=active\\nUnitFileState=enabled\\nMainPID=4242\\nInvocationID=run-4242\\nNeedDaemonReload=no\\n' '${unitDir()}' "$4";;
esac
`);
  chmodSync(join(dir, "bin/systemctl"), 0o755);
  process.env.PATH = `${join(dir, "bin")}:${path}`;

  try {
    const exit = await runExit(Effect.flip(down(config)));

    expect(Exit.isSuccess(exit) && exit.value._tag === "OfficeError" ? exit.value.message : exit).toContain(`${join(unitDir(), native)} changed since office wrote it`);
    expect(readFileSync(join(unitDir(), native), "utf8")).toBe(edited);
    expect(existsSync(join(config.state, "systemd", `${native}.json`))).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(dir, "systemctl.calls"), "utf8")).toContain(`--user stop ${plan.unit}\n`);
    expect(await run(updatePeer(config))).toBeUndefined();
  } finally {
    process.env.PATH = path;
    rmSync(plan.path, { force: true });
    rmSync(join(unitDir(), native), { force: true });
  }
});
