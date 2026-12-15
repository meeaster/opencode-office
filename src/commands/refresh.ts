import { Effect } from "effect";
import { Command } from "effect/cli";

import { problemLines } from "../gather.ts";
import type { Gathered } from "../gather.ts";
import { officeInfo } from "../lifecycle-inputs.ts";
import { machineData, OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import type { Reporter, Stage } from "../report/index.ts";
import { checkStage } from "./check/run.ts";
import { up } from "./compose.ts";
import { commandProject, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";
import { publishProject } from "./publication.ts";
import { readCompleted } from "../typed-publication/record.ts";
import { finishSync, syncClones } from "./sync.ts";

export const resolveSelected = Effect.fn("refresh.resolveSelected")(function* (office: Office, gathered: Gathered, stage: Stage) {
  if (!gathered.complete) {
    return yield* new OfficeError({ message: `cannot resolve an incomplete selection: ${problemLines(gathered.problems).join("; ") || [...gathered.unread].join(", ")}` });
  }

  const completed: Array<string> = [];

  for (const { entry: { name }, manifest, settings } of gathered.packages) {
    if (!manifest.resolve) {
      continue;
    }
    const resolve = manifest.resolve({ office: officeInfo(office), machineData: machineData(office, name), settings: structuredClone(settings) });

    yield* stage.inherit(`resolving ${name}`, resolve).pipe(
      Effect.mapError(error => new OfficeError({ message: `package ${name}: resolve failed: ${error.message}` })),
      Effect.tapError(error => stage.fail(error.message)),
    );
    completed.push(name);
    yield* stage.note(`resolved ${name}`);
  }

  yield* stage.done(completed.length ? `resolved ${completed.join(", ")}` : "no selected package has a resolve hook");
});

const startAndCheck = Effect.fnUntraced(function* (office: Office, gathered: Gathered, reporter: Reporter, verbose: boolean) {
  const services = yield* reporter.stage("Services", { key: "services" });
  yield* services.done((yield* up(office, { gathered, appliedRecord: yield* readCompleted(office.dir) })).summary);
  yield* checkStage(office, reporter, verbose, gathered);
  yield* reporter.finish([]);
});

export const refreshCommand = Command.make("refresh", {}, () => Effect.gen(function* () {
  const verbose = yield* VerboseFlag;
  const project = yield* commandProject;
  const { office } = project;

  yield* withReporter("refresh", office, reporter => Effect.gen(function* () {
    yield* resolveSelected(office, project.gather, yield* reporter.stage("Package resolutions", { key: "resolve" }));
    const stage = yield* reporter.stage("Repositories and packages", { key: "sync" });
    const changes = yield* publishProject(project, project.fingerprintBefore, {
      packagesOnly: false, verbose, stage, refreshClones: syncClones(office, stage).pipe(Effect.map(result => result.changes)),
    });
    yield* finishSync(stage, changes);
    yield* startAndCheck(office, project.gather, reporter, verbose);
  }), { verbose });
})).pipe(
  Command.withDescription("update project collections, resolve selected packages, run a full sync, start services with ordinary up, then check office health"),
  Command.withShortDescription("update collections, resolve packages, sync fully, start services and check"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
