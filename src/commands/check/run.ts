import { Console, Effect, Ref } from "effect";
import { Command } from "effect/cli";

import { machineReport } from "../../features/machine/owned-files.ts";
import { machineReconciliation } from "../../features/machine/plan.ts";
import { matchesServerUnit, requireServerConsent } from "../../features/opencode/server-units.ts";
import { planServer, serverReport } from "../../features/opencode/host-server.ts";
import { unitStatus } from "../../features/systemd/units.ts";
import { type Gathered, gatherPackages } from "../../gather.ts";
import { type Office, OfficeError } from "../../office.ts";
import { onTerminal, type Reporter, type Stage } from "../../report/index.ts";
import { commandOffice, exitStatus, inReader, OfficeFlag, VerboseFlag, withReporter } from "../invocation.ts";
import { anyFailure, checkLine, context, messageOf, type Report } from "./context.ts";
import { firewallChecks, officeToolChecks, shellCheck, toolsNotes } from "./host.ts";
import { drift, packageChecks, panelChecks, withdrawnClones } from "./packages.ts";
import { effectCheck, outsideSection, versionChecks } from "./repository.ts";
import { runtime } from "./runtime.ts";
import { spawnChecks } from "./services.ts";

/**
 * Without a terminal stage, keep each original plain-text line for scripts and setup. Gathers the
 * packages once, unless the caller (the reader that finishes setup or refresh) passes its gathering.
 * Succeeds with whether every check passed.
 */
export const check = Effect.fn("check.check")(function* (office: Office, stage?: Stage, verbose = false, gathered?: Gathered) {
  const counts = yield* Ref.make({ passed: 0, warnings: 0, failed: 0 });
  // The stage gets the checks' lines when the check moves to its next step, and at the end.
  const queued = yield* Ref.make<readonly { kind: "warn" | "error" | "note"; text: string }[]>([]);
  const flush = stage === undefined ? Effect.void : Effect.flatMap(Ref.getAndSet(queued, []), lines => Effect.forEach(lines, ({ kind, text }) => stage[kind](text), { discard: true }));
  const detail = (text: string) => Effect.andThen(flush, stage?.detail(text) ?? Effect.void);
  // Every line goes to the console as it comes without a stage, `plain` where it reads differently there; a stage shows notes only when verbose.
  const show = (kind: "warn" | "error" | "note", text: string, plain = text) =>
    stage === undefined ? Console.log(plain) : kind === "note" && !verbose ? Effect.void : Ref.update(queued, lines => [...lines, { kind, text }]);

  const report: Report = (ok, name, detail) => Effect.andThen(
    Ref.update(counts, (count) => {
      const tally = ok === "warn" ? "warnings" : ok ? "passed" : "failed";

      return { ...count, [tally]: count[tally] + 1 };
    }),
    show(ok === "warn" ? "warn" : ok ? "note" : "error", checkLine(ok, name, detail)),
  );

  yield* detail("office folders and packages");
  const run = yield* context(office, gathered ?? (yield* gatherPackages(office, { machine: true })));
  const problems = yield* drift(office, run);

  yield* report(problems.length === 0, "office.yaml and folders", problems.length === 0 ? "in sync" : `${problems.length} problems`);

  for (const problem of problems) yield* show("error", problem, `     - ${problem}`);

  yield* packageChecks(office, report, run);
  yield* withdrawnClones(office, report);
  yield* spawnChecks(office, report);

  yield* detail("host tools and machine settings");
  yield* officeToolChecks(office, report);

  for (const note of yield* toolsNotes(office)) yield* report("warn", "tools", note);

  yield* firewallChecks(office, report);

  for (const line of yield* machineReport(office, yield* machineReconciliation, run.claims)) yield* report(line.ok, line.name, line.detail);

  if (office.opencode.managed !== undefined) {
    yield* anyFailure(Effect.gen(function* () {
      yield* requireServerConsent(office);

      const plan = yield* planServer(office);
      const matches = yield* matchesServerUnit(office, plan);

      return yield* serverReport(office, plan, matches);
    })).pipe(Effect.matchEffect({
      onSuccess: (status) => report(status.ok, "managed OpenCode", status.detail),
      onFailure: (error) => report(false, "managed OpenCode", messageOf(error)),
    }));
  }

  if (run.gathered.complete) yield* unitStatus(office, run.gathered, report);

  yield* shellCheck(report);

  yield* panelChecks(office, report, run);

  yield* versionChecks(office, report);
  yield* effectCheck(office, report);
  const root = yield* runtime(office, report, run, stage);

  yield* detail("outside skills and plugins");
  yield* outsideSection(office, report, root, line => show("note", line), run);
  yield* flush;

  const { passed, warnings, failed } = yield* Ref.get(counts);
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
}))).pipe(
  Command.withDescription("report drift from office.yaml and the tool, the running containers and opted-in managed OpenCode, the applied settings included; it writes nothing (office sync publishes them)"),
  Command.withShortDescription("report drift from office.yaml and the tool, the running services and managed OpenCode; writes nothing"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
