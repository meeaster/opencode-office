import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";

import { publishUnit, readUnit, unitMise, unitPackage, unitProject, writeUnit } from "./typed-unit.ts";
import { publishedView } from "../../src/gather.ts";
import { syncTools } from "../../src/features/mise-integration/delivery.ts";
import { changeText } from "../../src/lib/change.ts";
import { machineReport, syncMachine } from "../../src/features/machine/owned-files.ts";
import { machineDirVariable, machineRecordVariable, miseConfigVariable } from "../../src/lib/env.ts";
import { machineReconciliation } from "../../src/features/machine/plan.ts";
import { fakeGitHubReleases } from "./github-releases.ts";
import { expectOfficeError, failureOf, run } from "./effect.ts";

export function machineFixture({ scratchHome = false } = {}) {
  const fixture = { dir: "", office: "", confD: "" };
  const variables = [machineRecordVariable, miseConfigVariable, machineDirVariable];

  if (scratchHome) {
    variables.push("HOME", "ZDOTDIR", "OFFICE_ENV_FILE", "XDG_DATA_HOME");
  }

  const saved = new Map(variables.map(name => [name, process.env[name]]));

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "office-machine-"));

    Object.assign(fixture, { dir, office: join(dir, "office"), confD: join(dir, "mise-config/conf.d") });
    process.env[machineRecordVariable] = join(dir, "record/machine.json");
    process.env[miseConfigVariable] = join(dir, "mise-config");
    process.env[machineDirVariable] = join(dir, "data");

    if (scratchHome) {
      process.env.HOME = join(dir, "home");
      delete process.env.ZDOTDIR;
      delete process.env.OFFICE_ENV_FILE;
      delete process.env.XDG_DATA_HOME;
    }
  });

  afterEach(() => {
    rmSync(fixture.dir, { recursive: true, force: true });

    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  return fixture;
}

export function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export async function machineOffice(dir: string) {
  return (await readUnit(dir)).office;
}

export async function machineUnitReport(dir: string) {
  const { office, gather } = await readUnit(dir);
  return run(machineReport(office, await run(machineReconciliation), publishedView(office, gather)));
}

export function makeMachineUnit(dir: string, { name = "t", demo = true } = {}) {
  writeUnit(dir, { minimal: true,
    identity: { name, state: join(dirname(dir), "state") },
    standard: { tools: { sfw: { track: "release", enabled: false } } },
    packages: demo ? ["demo"] : [],
  });
  unitPackage(dir, "demo", `{
    setup: ctx => mise.installs.add(ctx, { name: "install", description: "Demo", destination: "~/.local/bin/demo", ready: "~/.local/bin/demo", script: "scripts/install.ts", executable: true }),
  }`, 'import { mise } from "@office/core/mise-integration/handles";', ["mise-integration"]);
  write(join(dir, "packages/demo/scripts/install.ts"), "");
  write(join(dir, "machine.mise.toml"), '# The office\'s own.\n[tools]\njq = "1.8.0"\n');
}

export async function syncMachineUnit(dir: string, minimumReleaseAgeHours = 72) {
  const { office, gather } = await run(unitProject(dir, minimumReleaseAgeHours).pipe(Effect.provide(unitMise(dir))));
  const published = publishedView(office, gather);
  const fragments = await run(syncTools(office, published.packages, [...published.selected]));
  const machine = await run(syncMachine(office, await run(machineReconciliation), published));
  return [...fragments, ...machine].map(changeText);
}

export async function expectSyncRefusal(dir: string, message: string) {
  expectOfficeError(await failureOf(publishUnit(dir).pipe(Effect.provide(Layer.merge(unitMise(dir), fakeGitHubReleases().layer)))), message);
}
