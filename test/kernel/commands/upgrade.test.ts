import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { ageFor, upgradeTools } from "../../../src/commands/upgrade.ts";
import { toolInputs } from "../../../src/runtime-policy.ts";
import { defaultPins } from "../../../src/versions.ts";
import { silentStage } from "../../../src/report/index.ts";
import { fakeMise, miseFailure } from "../../support/mise.ts";
import { failureOf, run } from "../../support/effect.ts";
import { writeRuntimeLock } from "../../support/runtime-lock.ts";
import { sharedToolsLock } from "../../support/test-package.ts";
import { readUnit, unitMise, unitProject, writeUnit } from "../../support/typed-unit.ts";

const capture = (lines: Array<string>) => (line: string) => Effect.sync(() => { lines.push(line); });

test("batch lookup honors the age and leaves ranges and failed installs alone; a stale shared policy holds machine.mise.toml", async () => {
  const root = mkdtempSync(join(tmpdir(), "office-upgrade-"));
  const dir = join(root, "studio");
  const project = '[tools]\nnode = "20"\njq = "1.7.1" # required\ngh = "2.75.0"\n';
  const machine = '[tools]\nnode = "18.0.0"\n';

  try {
    writeUnit(dir, { standard: { tools: {
      // Socket Firewall off, so the native pins' installs run mise itself.
      executor: { pin: defaultPins.executor.version }, mise: { pin: defaultPins.mise.version }, sfw: { pin: defaultPins.sfw.version, enabled: false },
    } } });
    const { office, gather } = await run(unitProject(dir, 120).pipe(Effect.provide(unitMise(dir))));
    writeFileSync(join(dir, "office.lock"), sharedToolsLock());
    await writeRuntimeLock(office);
    writeFileSync(join(dir, "mise.toml"), project);
    writeFileSync(join(dir, "machine.mise.toml"), machine);
    const mise = fakeMise({ executable: "mise" }, {
      outdated: () => Effect.succeed({ unchecked: [], rows: {
        node: { requested: "20", current: "20.5.0", latest: "24.0.0" },
        jq: { requested: "1.7.1", current: "1.7.1", latest: "1.8.0" },
        gh: { requested: "2.75.0", current: "2.75.0", latest: "2.80.0" },
      } }),
      // A build's errors come before mise's own lines; the report keeps the trailing ones.
      install: (_command, _dir, specs) => specs.includes("gh@2.80.0") ? Effect.fail(miseFailure([
        "   Compiling gh v2.80.0",
        "error[E0425]: cannot find value `token` in this scope",
        "",
        "\u001b[1merror\u001b[0m: could not compile `gh` (bin \"gh\") due to 1 previous error",
        "mise ERROR Failed to install gh@2.80.0: cargo failed",
        "mise ERROR Version: 2026.11.7",
        "mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information",
        "",
      ].join("\n"))) : Effect.void,
    });
    const errors: Array<string> = [];
    const warnings: Array<string> = [];
    const stage = { ...silentStage, error: capture(errors), warn: capture(warnings) };
    const options = { commit: false, applied: true, packages: toolInputs(gather.packages) };
    await failureOf(upgradeTools(office, stage, options).pipe(Effect.provide(mise.layer)));
    expect(errors).toEqual(["mise.toml: gh 2.75.0 → 2.80.0: install failed: error[E0425]: cannot find value `token` in this scope | error: could not compile `gh` (bin \"gh\") due to 1 previous error | mise ERROR Failed to install gh@2.80.0: cargo failed"]);
    expect(warnings.join("\n")).toContain("Skipped shared tools and machine.mise.toml: office.lock no longer matches the applied tool demands");
    expect(mise.asked("outdated").map(call => call.args)).toEqual([["mise", dir, ["node@20", "jq@1.7.1", "gh@2.75.0"], "120h"]]);
    expect(readFileSync(join(dir, "mise.toml"), "utf8")).toBe(project.replace("1.7.1", "1.8.0"));
    expect(readFileSync(join(dir, "machine.mise.toml"), "utf8")).toBe(machine);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("upgrade-tools waits a runtime's own age, else the office's, and the office's for every mise tool", async () => {
  const root = mkdtempSync(join(tmpdir(), "office-upgrade-ages-"));
  const dir = join(root, "studio");

  try {
    writeUnit(dir);
    const defaults = (await readUnit(dir)).office;
    expect(ageFor(defaults)).toBe("72h");
    expect(ageFor(defaults, "sfw")).toBe("72h");
    expect(ageFor(defaults, "executor")).toBe("7d");

    writeUnit(dir, { standard: { tools: {
      sfw: { track: "release", minimum_release_age: "0d" },
      executor: { track: "release", minimum_release_age: "9d" },
      mise: { pin: defaultPins.mise.version },
    } } });
    const { office } = await run(unitProject(dir, 24).pipe(Effect.provide(unitMise(dir))));
    expect(ageFor(office)).toBe("24h");
    expect(ageFor(office, "sfw")).toBe("0d");
    expect(ageFor(office, "executor")).toBe("9d");
    expect(ageFor(office, "mise")).toBe("24h");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
