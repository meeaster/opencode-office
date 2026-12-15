import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";

import { collectReports } from "../../../../test/support/check-report.ts";
import { expectOfficeError, failureOf, run, runExit } from "../../../../test/support/effect.ts";
import { readUnit, syncUnit, unitPackage, writeUnit } from "../../../../test/support/typed-unit.ts";
import { context } from "../../../commands/check/context.ts";
import { packageChecks } from "../../../commands/check/packages.ts";
import { prepareAppliedUp, runUpHooks } from "../../../commands/compose.ts";
import { setupServices } from "../../../commands/setup.ts";
import { onboardPackages } from "../../../lifecycle-inputs.ts";
import { PlainReporter } from "../../../report/plain.ts";
import type { Answer, Question } from "../../../report/reporter.ts";
import { readCompleted } from "../../../typed-publication/record.ts";

let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "office-onboard-"));
  root = join(home, "office");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function fixture(onboard: string) {
  unitPackage(root, "consumer", `{
    setup: ctx => opencode.config.add(ctx, { key: "probe", value: true }),
    settings: Schema.Struct({ label: Schema.String }),
    up: ({ office }) => Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).writeFileString(office.dir + "/started", "up");
    }),
    onboard: ${onboard},
    check: ({ office }) => Effect.gen(function* () {
      const message = yield* (yield* FileSystem.FileSystem).readFileString(office.dir + "/answer");
      return [{ level: "passed", message }];
    }),
  }`, 'import { FileSystem } from "effect"; import { opencode } from "@office/core/opencode/handles";', ["provider", "opencode"]);
  unitPackage(root, "provider", `{ onboard: () => Effect.succeed({ nextSteps: ["Open the dashboard"] }) }`);
  writeUnit(root, { packages: [{ name: "consumer", settings: { label: "Name" } }, "provider"] });
  await syncUnit(root);
  const project = await readUnit(root);
  const record = await run(readCompleted(project.installation));
  const gathered = { ...project.gather, packages: project.gather.packages.filter(item => ["consumer", "provider"].includes(item.entry.name)) };
  return { project, record, gathered };
}

function answer<Q extends Question>(question: Q, value: string | boolean): value is Answer<Q> {
  return typeof value === (question.kind === "confirm" ? "boolean" : "string");
}

test("setup hooks see started services, answers and settings; checks see the result and finish shows providers' steps first", async () => {
  const { project, record } = await fixture(`({ office, machineData, entries, settings, interactive, ask, progress }) => Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const contribution = entries(opencode.config).find(item => item.owner === "consumer");
    if (!interactive || !contribution || contribution.folder !== contribution.root) return yield* new PackageError({ message: "missing inputs" });
    const started = yield* fs.readFileString(office.dir + "/started");
    const name = yield* ask({ kind: "text", message: settings.label });
    if (!(yield* ask({ kind: "confirm", message: "Save " + name }))) return;
    yield* progress("saving");
    yield* fs.writeFileString(office.dir + "/answer", started + ":" + name);
    return { nextSteps: ["Visit " + machineData] };
  })`);
  const { office } = project;
  const lines: Array<string> = [];
  const reporter = new PlainReporter("setup", false, line => Effect.sync(() => { lines.push(line); }));
  const questions: Array<string> = [];
  const ask = <Q extends Question>(question: Q) => {
    questions.push(question.message);
    const value = question.kind === "text" ? "Pat" : true;
    return answer(question, value) ? Effect.succeed(value) : Effect.die("unexpected question");
  };
  const reports = collectReports();
  const start = Effect.gen(function* () {
    const applied = yield* prepareAppliedUp(record, project.gather);
    const packages = { ...applied.packages, packages: applied.packages.packages.filter(item => ["consumer", "provider"].includes(item.entry.name)) };
    yield* runUpHooks(applied.office, packages, new Set(), record, false);
    return { office: applied.office, packages, summary: "started" };
  });
  await run(setupServices(Object.assign(reporter, { interactive: true, ask }), record.packages, "", start, () => Effect.gen(function* () {
    yield* packageChecks(office, reports.report, yield* context(office, project.gather, project), Effect.succeed([]));
  })));
  expect(questions).toEqual(["Name", "Save Pat"]);
  expect(lines).toContain("services: package consumer: saving");
  expect(reports.lines()).toContain("ok   package consumer: up:Pat");
  expect(lines.filter(line => line.startsWith("next:")).slice(0, 2)).toEqual(["next: Open the dashboard", `next: Visit ${home}/state/data/consumer`]);
});

test("an unattended prompt fails with the package and question; cancellation interrupts setup", async () => {
  const { project, record, gathered } = await fixture('({ ask }) => ask({ kind: "text", message: "Owner" })');
  const reporter = new PlainReporter("setup", false);
  const onboard = () => onboardPackages(project.office, gathered, record.packages, reporter);
  expectOfficeError(await failureOf(onboard()), "package consumer: its onboard failed: Owner: cannot prompt during non-interactive setup");
  Object.assign(reporter, { interactive: true, ask: () => Effect.interrupt });
  expect(Exit.hasInterrupts(await runExit(onboard()))).toBe(true);
});

test("a package failure stops onboarding with its name and message", async () => {
  const { project, record, gathered } = await fixture('() => Effect.fail(new PackageError({ message: "no account" }))');
  expectOfficeError(await failureOf(onboardPackages(project.office, gathered, record.packages, new PlainReporter("setup", false))), "package consumer: its onboard failed: no account");
});
