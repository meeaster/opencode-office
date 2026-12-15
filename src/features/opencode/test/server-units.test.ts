import { expect, test } from "bun:test";
import { Effect, Exit, Predicate } from "effect";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostFolders } from "../../../../test/support/machine-folders.ts";

import { machineFixture, write } from "../../../../test/support/machine.fixture.ts";
import { fakeUserSystemd } from "../../../../test/support/user-systemd.ts";
import { down } from "../../../commands/launcher/recovery.ts";
import { recordTimers } from "../../recovery/native.ts";
import { failureOf as cliFailureOf, runExit as cliRunExit, run as cliRun } from "../../../../test/support/effect.ts";
import { readUnit, writeUnit } from "../../../../test/support/typed-unit.ts";
import { changeText } from "../../../lib/change.ts";
import { releaseMachine, syncMachine } from "../../machine/owned-files.ts";
import { machineReconciliation } from "../../machine/plan.ts";
import { grantConsent, readMachine } from "../../machine/record.ts";
import { unitDir } from "../../../../test/support/machine-folders.ts";
import { serverUnit, serverUnitPath, updatePeer } from "../host-server.ts";
import { matchesServerUnit, removeUnwantedServer, writeServerUnit } from "../server-units.ts";

const fixture = machineFixture();

function serverOffice(name = "t") {
  const { office, dir } = fixture;
  writeUnit(office, {
    identity: { name, state: join(dir, "state") },
    standard: {
      opencode: { server: { url: "http://127.0.0.1:49999" } },
      tools: { sfw: { track: "release", enabled: false } },
    },
  });
  return readUnit(office);
}

/** An in-memory user manager, and runners that run against it. */
function manager() {
  const fake = fakeUserSystemd();

  return {
    fake,
    run: <A, E>(effect: Parameters<typeof cliRun<A, E>>[0]) => cliRun(Effect.provide(effect, fake.layer)),
    runExit: <A, E>(effect: Parameters<typeof cliRunExit<A, E>>[0]) => cliRunExit(Effect.provide(effect, fake.layer)),
    failureOf: <A, E>(effect: Parameters<typeof cliFailureOf<A, E>>[0]) => cliFailureOf(Effect.provide(effect, fake.layer)),
  };
}

test("the managed server unit goes through the unit writer: consent and a recorded env.sh first, held while it runs, never over a file office didn't write", async () => {
  const { office: config, gather } = await serverOffice("test-server-record");
  const { fake, run, failureOf } = manager();
  const receipt = async () => (await run(readMachine()))?.files.find(file => file.path === plan.path);

  // The record names the bytes before the manager rereads them.
  fake.reloaded.push(() => {
    const bytes = readFileSync(plan.path);
    const written: { files: Array<{ path: string }> } = JSON.parse(readFileSync(hostFolders().machineRecord, "utf8"));

    expect(written.files.find(file => file.path === plan.path)).toMatchObject({ sha256: createHash("sha256").update(bytes).digest("hex") });
  });

  const place = (unit: typeof plan, upgrade = false) => run(writeServerUnit(config, unit, { upgrade }));
  const refused = async (unit: typeof plan, upgrade = false) => (await failureOf(writeServerUnit(config, unit, { upgrade }))).message;

  const plan = {
    unit: serverUnit(config), path: serverUnitPath(hostFolders(), config),
    program: "/path/to/opencode", revision: "test", text: "# managed unit fixture\n", hasSecrets: false,
  };

  expect(await refused(plan)).toContain("requires consent");
  await run(grantConsent(config, ""));
  expect(await refused(plan)).toContain("recorded environment file");
  await run(syncMachine(config, await run(machineReconciliation), gather));
  write(plan.path, "# somebody else's unit\n");
  expect(await refused(plan)).toContain(`${plan.path} exists and office didn't write it`);
  unlinkSync(plan.path);

  expect(await place(plan)).toBe("written");
  expect(fake.calls).toEqual(["reload"]);
  fake.reset();
  expect(await place(plan, true)).toBe("unchanged");
  expect(fake.calls).toEqual([]);
  expect(await run(matchesServerUnit(config, plan))).toBe("current");

  const programOnly = { ...plan, program: "/different/opencode" };

  expect(await place(programOnly)).toBe("unchanged");
  expect(await receipt()).toMatchObject({ program: programOnly.program });
  expect(fake.calls).toEqual([]);
  expect(readFileSync(plan.path, "utf8")).toBe(plan.text);

  expect(await run(syncMachine(config, await run(machineReconciliation), gather))).toEqual([]);
  expect(await run(matchesServerUnit(config, plan))).toBe("current");

  // A changed definition waits while the unit runs, and --upgrade writes and reloads it; restarting is startServer's.
  const next = { ...plan, revision: "next", text: "# managed unit fixture, next revision\n" };

  await run(fake.service.start(plan.unit));
  fake.reset();
  expect(await place(next)).toBe("held");
  expect(fake.calls).toEqual([]);
  expect(readFileSync(plan.path, "utf8")).toBe(plan.text);
  expect(await run(matchesServerUnit(config, next))).toBe("pending");
  expect(await place(next, true)).toBe("written");
  expect(fake.calls).toEqual(["reload"]);
  expect(await run(matchesServerUnit(config, next))).toBe("current");

  fake.overrides.set(plan.unit, { dropIns: `${plan.path}.d/override.conf` });
  expect(await refused(plan, true)).toContain("has drop-ins");
  fake.overrides.set(plan.unit, { fragment: "/etc/systemd/user/shadow.service" });
  expect(await refused(plan, true)).toContain("is loaded from /etc/systemd/user/shadow.service");
  fake.overrides.clear();

  writeFileSync(plan.path, "# edited\n");
  expect(await run(matchesServerUnit(config, next))).toBe("different");
  expect(await refused(next, true)).toContain("changed since office wrote it");
  expect((await run(releaseMachine(config, await run(machineReconciliation)))).map(changeText).join("\n")).toContain(`FAILED to remove ${plan.path}`);
  expect(readFileSync(plan.path, "utf8")).toBe("# edited\n");
  unlinkSync(plan.path);
});

test("down stops managed OpenCode and removes its wanted marker even when it refuses an edited package unit, so the updater leaves it stopped", async () => {
  const { office: config, gather } = await serverOffice();
  const plan = { unit: serverUnit(config), path: serverUnitPath(hostFolders(), config), program: "/path/to/opencode", revision: "test", text: "# managed unit fixture\n", hasSecrets: false };
  const native = "office-t-pkg-demo.greeter.service";
  const edited = "[Service]\nExecStart=/bin/true\n# edited\n";
  const marker = join(config.state, "managed-opencode.wanted");
  const { fake, run, runExit } = manager();

  await run(grantConsent(config, ""));
  await run(syncMachine(config, await run(machineReconciliation), gather));
  await run(writeServerUnit(config, plan, { upgrade: false }));
  await run(fake.service.start(plan.unit));
  await run(recordTimers(config, "demo", []));
  write(marker, "");
  write(join(config.state, "systemd", `${native}.json`), JSON.stringify({ owner: "demo", sha256: createHash("sha256").update("[Service]\nExecStart=/bin/true\n").digest("hex") }));
  write(join(unitDir(), native), edited);
  fake.reset();

  try {
    const exit = await runExit(Effect.flip(down(config.dir)));

    expect(Exit.isSuccess(exit) && Predicate.isTagged(exit.value, "OfficeError") ? exit.value.message : exit).toContain(`${join(unitDir(), native)} changed since office wrote it`);
    expect(readFileSync(join(unitDir(), native), "utf8")).toBe(edited);
    expect(existsSync(join(config.state, "systemd", `${native}.json`))).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(fake.calls).toEqual([`stop ${plan.unit}`]);
    expect(fake.state(plan.unit).active).toBe("inactive");
    expect(await run(updatePeer(config))).toBeUndefined();
  } finally {
    rmSync(plan.path, { force: true });
    rmSync(join(unitDir(), native), { force: true });
  }
});

test("removing opencode stops and removes the previously recorded server", async () => {
  const { office: config, gather } = await serverOffice();
  const plan = { unit: serverUnit(config), path: serverUnitPath(hostFolders(), config), program: "/path/to/opencode", revision: "test", text: "# managed unit fixture\n", hasSecrets: false };
  const { fake, run } = manager();
  await run(grantConsent(config, ""));
  await run(syncMachine(config, await run(machineReconciliation), gather));
  await run(writeServerUnit(config, plan, { upgrade: false }));
  await run(fake.service.start(plan.unit));
  writeUnit(fixture.office, { standard: { tools: { sfw: { track: "release", enabled: false } } } });
  await run(removeUnwantedServer((await readUnit(fixture.office)).office));
  expect(fake.state(plan.unit).active).toBe("inactive");
  expect(existsSync(plan.path)).toBe(false);
  expect((await run(readMachine()))?.files.some(file => file.path === plan.path)).toBe(false);
});
