import { Effect } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import { publishProject } from "./publication.ts";
import { OfficeError } from "../office.ts";
import type { Stage } from "../report/index.ts";
import { isFailure } from "../lib/change.ts";
import type { Change } from "../lib/change.ts";
import { commandProject, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

/** The sync result in one line: how many changes succeeded and how many failed. */
export function summarize(changes: Array<Change>): string {
  const failed = changes.filter(isFailure).length;
  const other = changes.length - failed;

  const parts = [
    other > 0 ? `${other} ${other === 1 ? "change" : "changes"}` : "",
    failed > 0 ? `${failed} failed` : "",
  ].filter(Boolean);

  return parts.length === 0 ? "already in sync" : parts.join(", ");
}

/** A sync stage's end: its summary, or a failure when any change failed. */
export const finishSync = Effect.fnUntraced(function* (stage: Stage, changes: Array<Change>) {
  const summary = summarize(changes);

  if (changes.some(isFailure)) {
    yield* stage.fail(summary);

    return yield* new OfficeError({ message: "Fix the sync failures above and run the command again" });
  }

  yield* stage.done(summary);
});

const scopeFlag = (name: string, description: string) => Flag.Boolean(name).pipe(Flag.withoutNegation, Flag.withDescription(description), Flag.withDefault(false));

export const syncCommand = Command.make(
  "sync",
  {
    packages: scopeFlag("packages", "apply packages without running full-sync work such as updating references"),
    releaseMachine: scopeFlag("release-machine", "only remove every file the office wrote on this machine, and its consent"),
  },
  ({ packages, releaseMachine: release }) => Effect.gen(function* () {
    if (release) {
      return yield* new OfficeError({ message: "Use the launcher to release this machine" });
    }
    const desired = yield* commandProject;
    const { office } = desired;
    const verbose = yield* VerboseFlag;

    yield* withReporter("sync", office, reporter => Effect.gen(function* () {
      const stage = yield* (packages ? reporter.stage("Packages", { key: "packages" }) : reporter.stage("Repositories and packages", { key: "repos" }));
      const changes = yield* publishProject(desired, desired.fingerprintBefore, {
        packagesOnly: packages, verbose, stage,
      });
      yield* finishSync(stage, changes);
      yield* reporter.finish([]);
    }), { verbose });
  }),
).pipe(
  Command.validate(({ packages, releaseMachine: release }) =>
    packages && release ? Effect.fail(new CliError.ValidationError({ message: "--packages and --release-machine each choose what sync does: give one at most" })) : Effect.void),
  Command.withDescription("install, restore and apply packages, publish their prepared outputs, link the office's tools into mise's global conf.d and run full-sync work such as repository checkouts"),
  Command.withShortDescription("install, restore and apply packages and run their full-sync work"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
