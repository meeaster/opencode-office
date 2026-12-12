import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigProvider, Effect } from "effect";

import { checkApplication } from "../../../src/commands/check/project.ts";
import { pin } from "../../../src/commands/pin.ts";
import { desiredObservation } from "../../../src/desired.ts";
import { writeSynced } from "../../../src/inspection.ts";
import { beginApplication, completeApplication } from "../../../src/typed-publication/record.ts";
import { stagePackages } from "../../../src/typed-publication/stage.ts";
import { expectOfficeError, failureOf, run } from "../../support/effect.ts";
import { readUnit, unitPackage, writeUnit } from "../../support/typed-unit.ts";

test("check rejects incomplete applications and distinguishes delivery drift from stale project inputs", async () => {
  const parent = mkdtempSync(join(tmpdir(), "office-check-"));
  const dir = join(parent, "studio");
  const config = ConfigProvider.fromEnv({ env: { HOME: parent, XDG_STATE_HOME: join(parent, "state") } });
  try {
    writeUnit(dir, {
      packages: ["note"],
      standard: { opencode: { server: { url: "http://localhost:49374" } } },
    });
    unitPackage(dir, "note", "{}");
    const project = await readUnit(dir);
    const { office, gather } = project;
    await run(pin(office));
    const folder = join(dir, ".office/candidate");
    mkdirSync(folder, { recursive: true });
    const staged = await run(stagePackages(office, gather.packages, folder));
    const pending = await run(beginApplication({ ...project, staged, fingerprint: project.fingerprintBefore }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, config),
    ));
    const check = checkApplication(project).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config));
    expectOfficeError(await failureOf(check), "Application incomplete");

    renameSync(join(folder, "packages"), join(dir, ".office/packages"));
    await run(completeApplication(pending).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config)));
    const { fingerprint, packages, jobs } = await run(desiredObservation(project));
    await run(writeSynced(dir, {
      fingerprint, packages, jobs, name: office.name, socketFirewall: office.socketFirewall,
      minimumReleaseAge: office.tools.minimumReleaseAge, phase: "complete", fullSync: "skipped", warnings: 0,
    }));
    await run(check);
    writeFileSync(join(dir, ".office/packages/note/unexpected"), "edited");
    expectOfficeError(await failureOf(check), "note: delivery missing or changed");
    unitPackage(dir, "note", "{ setup: () => Effect.void }");
    expectOfficeError(await failureOf(check), "Project inputs changed");
    expect(existsSync(join(dir, ".office/runtime/desired.json"))).toBe(false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
