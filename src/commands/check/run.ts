import { Console, Effect, Ref } from "effect";
import { Command } from "effect/cli";

import { requireResolutions } from "../../resolutions.ts";
import { checkApplication } from "./project.ts";
import { machineReport } from "../../features/machine/owned-files.ts";
import { machineUse, machineReconciliation } from "../../features/machine/plan.ts";
import { matchesServerUnit, requireServerConsent } from "../../features/opencode/server-units.ts";
import { planServer, serverReport } from "../../features/opencode/host-server.ts";
import { unitStatus } from "../../features/systemd/units.ts";
import { officeCommands } from "../../features/tools/host-tools.ts";
import type { Gathered } from "../../gather.ts";
import { OfficeError, selectsPackage } from "../../office.ts";
import type { Office } from "../../office.ts";
import { onTerminal } from "../../report/index.ts";
import type { Reporter, Stage } from "../../report/index.ts";
import { commandOffice, commandProject, exitStatus, OfficeFlag, VerboseFlag, withReporter } from "../invocation.ts";
import { anyFailure, checkLine, context, messageOf } from "./context.ts";
import type { Report } from "./context.ts";
import { firewallChecks, officeToolChecks, officeToolLookup, shellCheck, toolsNotes } from "./host.ts";
import { inOrder } from "./ordered.ts";
import type { Emit } from "./ordered.ts";
import { drift, packageChecks, panelChecks, withdrawnClones } from "./packages.ts";
import { claudeNote } from "../../features/opencode/outside.ts";
import { outsideSection, versionChecks } from "./repository.ts";
import { runtime } from "./runtime.ts";
import { servicesRunning, serviceStates, spawnChecks } from "./services.ts";

// How many of the check's steps run at once; most of their time is spent waiting on other programs.
const concurrency = 4;

/** Verify the admitted selection before probing runtime state with its delivered paths. */
export const check = Effect.fn("check.check")(function* (office: Office, stage?: Stage, verbose = false, gathered?: Gathered) {
  const desired = yield* commandProject;
  yield* requireResolutions(office, gathered ?? desired.gather, "check");
  const delivered = yield* checkApplication(desired);
  const counts = yield* Ref.make({ passed: 0, warnings: 0, failed: 0 });
  // The stage gets the checks' lines when the check moves to its next step, and at the end.
  const queued = yield* Ref.make<ReadonlyArray<{ kind: "warn" | "error" | "note"; text: string }>>([]);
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

  const states = yield* Effect.cached(serviceStates(office));
  const asked = { states, running: servicesRunning(states), lookup: yield* officeToolLookup(office) };

  yield* Effect.forkScoped(Effect.all([Effect.ignore(asked.running), ...(selectsPackage(office, "office") ? officeCommands.map(asked.lookup) : [])], { concurrency: officeCommands.length + 1, discard: true }));

  yield* detail("office folders and packages");
  const run = yield* context(office, delivered, desired);
  const problems = yield* drift(office, run);

  yield* report(problems.length === 0, "office.ts and folders", problems.length === 0 ? "in sync" : `${problems.length} problems`);

  for (const problem of problems) {
    yield* show("error", problem, `     - ${problem}`);
  }

  // Each step's own output, performed in this order whichever finishes first.
  const step = <E, R>(body: (output: { report: Report; show: typeof show; detail: typeof detail; stage?: Pick<Stage, "detail"> }) => Effect.Effect<unknown, E, R>) => (emit: Emit) => Effect.asVoid(body({
    report: (ok, name, text) => emit(report(ok, name, text)),
    show: (kind, text, plain) => emit(show(kind, text, plain)),
    detail: text => emit(detail(text)),
    stage: stage === undefined ? undefined : { detail: text => emit(stage.detail(text)) },
  }));

  const machine = yield* machineUse(office, delivered);
  const steps = [
    step(output => packageChecks(office, output.report, run, asked.running)),
    step(output => withdrawnClones(office, output.report)),
    step(output => spawnChecks(office, output.report, asked.running)),
    step(output => selectsPackage(office, "office") ? Effect.andThen(output.detail("host tools and machine settings"), officeToolChecks(office, output.report, asked.lookup)) : Effect.void),
    step(output => selectsPackage(office, "tools") ? Effect.flatMap(toolsNotes(office), notes => Effect.forEach(notes, note => output.report("warn", "tools", note), { discard: true })) : Effect.void),
    step(output => selectsPackage(office, "tools") ? firewallChecks(office, output.report) : Effect.void),
    step(output => Effect.gen(function* () {
      if (machine === "none") {
        return;
      }
      for (const line of yield* machineReport(office, yield* machineReconciliation, run.gathered)) {
        yield* output.report(line.ok, line.name, line.detail);
      }
    })),
    step(output => office.opencode === undefined ? Effect.void : anyFailure(Effect.gen(function* () {
      yield* requireServerConsent(office);

      const plan = yield* planServer(office);
      const matches = yield* matchesServerUnit(office, plan);

      return yield* serverReport(office, plan, matches);
    })).pipe(Effect.matchEffect({
      onSuccess: (status) => output.report(status.ok, "managed OpenCode", status.detail),
      onFailure: (error) => output.report(false, "managed OpenCode", messageOf(error)),
    }))),
    step(output => unitStatus(office, run.gathered, output.report)),
    step(output => machine === "wanted" ? shellCheck(output.report) : Effect.void),
    step(output => selectsPackage(office, "opencode") ? panelChecks(office, output.report, run) : Effect.void),
    step(output => selectsPackage(office, "tools") ? versionChecks(office, output.report) : Effect.void),
    step(output => output.report(true, "effect", "using the verified project peer")),
    step(output => Effect.gen(function* () {
      const root = yield* runtime(office, output.report, run, asked, output.stage);

      const claude = yield* claudeNote(office.packages);
      if (claude !== undefined) {
        yield* output.show("note", `info outside the office: ${claude}`);
      }
      if (!selectsPackage(office, "opencode")) {
        return;
      }
      yield* output.detail("outside skills and plugins");
      yield* outsideSection(office, output.report, root, line => output.show("note", line), run);
    })),
  ] as const;
  // The run's errors and services are every step's, which an array of differently typed steps doesn't infer by itself.
  type Steps = ReturnType<(typeof steps)[number]>;

  yield* inOrder<Effect.Error<Steps>, Effect.Services<Steps>>(steps, concurrency);
  yield* flush;

  const { passed, warnings, failed } = yield* Ref.get(counts);
  const summary = `${passed} passed, ${warnings} warnings, ${failed} failed`;

  if (failed) {
    yield* stage?.fail(summary) ?? Effect.void;
  } else {
    yield* stage?.done(summary) ?? Effect.void;
  }

  return failed === 0;
}, Effect.scoped);

/** The health check as a reporter's stage, failing the command when it finds problems. */
export const checkStage = Effect.fnUntraced(function* (office: Office, reporter: Reporter, verbose: boolean, gathered?: Gathered) {
  const stage = yield* reporter.stage("Health check", { key: "check" });
  const ok = yield* check(office, reporter.interactive ? stage : undefined, verbose, gathered);

  if (!reporter.interactive) {
    if (ok) {
      yield* stage.done("office check passed");
    } else {
      yield* stage.fail("office check found problems");
    }
  }

  if (!ok) {
    return yield* new OfficeError({ message: "Fix the reported checks and run office check again" });
  }
});

export const checkCommand = Command.make("check", {}, () => Effect.gen(function* () {
  const office = yield* commandOffice;
  const verbose = yield* VerboseFlag;

  if (yield* onTerminal) {
    yield* withReporter("check", office, reporter => Effect.gen(function* () {
      yield* checkStage(office, reporter, verbose);
      yield* reporter.finish([]);
    }), { verbose });
  } else if (!(yield* check(office))) {
    yield* exitStatus(1);
  }
})).pipe(
  Command.withDescription("report drift from the project and its last sync, the running containers and opted-in managed OpenCode, the applied settings included; it writes nothing (office sync publishes them)"),
  Command.withShortDescription("report drift from the project and its last sync, the running services and managed OpenCode; writes nothing"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
