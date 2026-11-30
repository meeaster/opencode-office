import { Console, Effect } from "effect";
import { Command } from "effect/cli";
import { httpClient } from "../../lib/http.ts";

import { machineReport } from "../../features/machine/owned-files.ts";
import { machineReconciliation } from "../../features/machine/plan.ts";
import { matchesServerUnit, requireServerConsent } from "../../features/opencode/server-units.ts";
import { planServer, serverReport } from "../../features/opencode/host-server.ts";
import { unitStatus } from "../../features/systemd/units.ts";
import { type Gathered, gatherPackages } from "../../gather.ts";
import { type Office, OfficeError } from "../../office.ts";
import { onTerminal, type Reporter, type Stage } from "../../report/index.ts";
import { commandOffice, exitStatus, inReader, OfficeFlag, VerboseFlag, withReporter } from "../invocation.ts";
import { anyFailure, context, messageOf, type Report } from "./context.ts";
import { firewallChecks, officeToolChecks, shellCheck, toolsNotes } from "./host.ts";
import { drift, packageChecks, panelChecks, withdrawnClones } from "./packages.ts";
import { outsideSection, versionChecks } from "./repository.ts";
import { runtime } from "./runtime.ts";
import { spawnChecks } from "./services.ts";

/**
 * Without a terminal stage, keep each original plain-text line for scripts and setup. Gathers the
 * packages once, unless the caller (the reader that finishes setup or refresh) passes its gathering.
 * Succeeds with whether every check passed.
 */
export const check = Effect.fn("check.check")(function* (office: Office, stage?: Stage, verbose = false, gathered?: Gathered) {
  let passed = 0;
  let warnings = 0;
  let failed = 0;
  // The checks call `report` synchronously, so the stage gets its lines at the next step or the end.
  const queued: { kind: "warn" | "error" | "note"; text: string }[] = [];
  const flush = Effect.suspend(() => stage === undefined ? Effect.void : Effect.forEach(queued.splice(0), ({ kind, text }) => stage[kind](text), { discard: true }));
  const detail = (text: string) => Effect.andThen(flush, stage?.detail(text) ?? Effect.void);

  const report: Report = (ok, name, detail) => {
    const line = `${ok === "warn" ? "WARN" : ok ? "ok  " : "FAIL"} ${name}: ${detail}`;

    if (ok === "warn") warnings++;
    else if (ok) passed++;
    else failed++;

    if (!stage) console.log(line);
    else if (ok === "warn") queued.push({ kind: "warn", text: line });
    else if (!ok) queued.push({ kind: "error", text: line });
    else if (verbose) queued.push({ kind: "note", text: line });
  };

  yield* detail("office folders and packages");
  const run = yield* context(office, gathered ?? (yield* gatherPackages(office, { machine: true })));
  const problems = yield* drift(office, run);

  report(problems.length === 0, "office.yaml and folders", problems.length === 0 ? "in sync" : `${problems.length} problems`);

  for (const problem of problems) {
    if (stage) yield* Effect.andThen(flush, stage.error(problem));
    else yield* Console.log(`     - ${problem}`);
  }

  yield* packageChecks(office, report, run);
  yield* withdrawnClones(office, report);
  yield* spawnChecks(office, report);

  yield* detail("host tools and machine settings");
  yield* officeToolChecks(office, report);

  for (const note of yield* toolsNotes(office)) report("warn", "tools", note);

  yield* firewallChecks(office, report);

  for (const line of yield* machineReport(office, machineReconciliation, run.claims)) report(line.ok, line.name, line.detail);

  if (office.opencode.managed !== undefined) {
    yield* anyFailure(Effect.gen(function* () {
      yield* requireServerConsent(office);

      const plan = yield* planServer(office);
      const matches = yield* matchesServerUnit(office, plan);

      return yield* serverReport(office, plan, matches);
    })).pipe(Effect.match({
      onSuccess: (status) => report(status.ok, "managed OpenCode", status.detail),
      onFailure: (error) => report(false, "managed OpenCode", messageOf(error)),
    }));
  }

  if (run.gathered.complete) yield* unitStatus(office, run.gathered, report);

  yield* shellCheck(report);

  yield* panelChecks(office, report, run);

  yield* versionChecks(office, report);
  const root = yield* runtime(office, report, run, stage);

  yield* detail("outside skills and plugins");
  yield* outsideSection(office, report, root, line => {
    if (!stage) console.log(line);
    else if (verbose) queued.push({ kind: "note", text: line });
  }, run);
  yield* flush;

  const summary = `${passed} passed, ${warnings} warnings, ${failed} failed`;

  if (failed) yield* stage?.fail(summary) ?? Effect.void;
  else yield* stage?.done(summary) ?? Effect.void;

  return failed === 0;
});

/** The health check as a reporter's stage, failing the command when it finds problems. */
export const checkStage = Effect.fnUntraced(function* (office: Office, reporter: Reporter, verbose: boolean, gathered?: Gathered) {
  const stage = yield* reporter.stage("Health check", { key: "check" });
  const ok = yield* check(office, reporter.interactive ? stage : undefined, verbose, gathered);

  if (!reporter.interactive) {
    if (ok) yield* stage.done("office check passed");
    else yield* stage.fail("office check found problems");
  }

  if (!ok) return yield* new OfficeError({ message: "Fix the reported checks and run office check again" });
});

export const checkCommand = Command.make("check", {}, () => inReader(Effect.gen(function* () {
  const office = yield* commandOffice;
  const verbose = yield* VerboseFlag;

  if (yield* onTerminal) {
    yield* withReporter("check", office, reporter => Effect.gen(function* () {
      yield* checkStage(office, reporter, verbose);
      yield* reporter.finish([]);
    }), { verbose });
  } else if (!(yield* check(office))) yield* exitStatus(1);
})).pipe(Effect.provide(httpClient))).pipe(
  Command.withDescription("report drift from office.yaml and the tool, the running containers and opted-in managed OpenCode, the applied settings included; it writes nothing (office sync publishes them)"),
  Command.withShortDescription("report drift from office.yaml and the tool, the running services and managed OpenCode; writes nothing"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
