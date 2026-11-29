// `office refresh`: move package pins, update the skills package's sources, run a full sync, then,
// in a reader bound to the set that sync published, start services with ordinary up and check.
import { Effect } from "effect";
import { Command } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { gatherPackages } from "../gather.ts";
import { plainPromise } from "../lib/plain.ts";
import { runReader } from "../loader/installed/reader.ts";
import { type Office, OfficeError } from "../office.ts";
import type { Stage } from "../report/index.ts";
import { checkStage } from "./check/run.ts";
import { up } from "./compose.ts";
import { commandOffice, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";
import { updatePackages } from "./pins.ts";
import { finishSync, sync } from "./sync.ts";

/**
 * Refresh's skills step: with the skills package selected, its `skills update` runs as the package
 * command it is, in a reader bound to the published package set, and a failure stops refresh.
 * Without the package there is nothing to update.
 */
const refreshSkills = Effect.fnUntraced(function* (office: Office, stage: Stage) {
  if (!office.packages.some(entry => entry.name === "skills")) return stage.done("the skills package isn't selected");

  stage.detail("office skills update");
  const status = yield* plainPromise(() => runReader(office.dir, ["skills", "update"]));

  if (status !== 0) {
    stage.fail(status === undefined ? "no package set is published yet" : "office skills update failed");

    return yield* new OfficeError({ message: status === undefined ? "run office sync first: no package set is published, so office skills update can't run" : "office skills update failed, so refresh stopped; fix the failure above and run office refresh again" });
  }

  stage.done("office skills update finished");
});

/** The finishing reader's part of refresh: one gathering for office up and the health check. */
export function finishRefresh(office: Office, verbose: boolean) {
  return withReporter("refresh", office, reporter => Effect.gen(function* () {
    const gathered = yield* plainPromise(() => gatherPackages(office, { machine: true }));
    const services = reporter.stage("Services", { key: "services" });
    services.done(yield* up(office, { gathered }));
    yield* checkStage(office, reporter, verbose, gathered);
    reporter.finish([]);
  }), { verbose }).pipe(Effect.provide(FetchHttpClient.layer));
}

export const refreshCommand = Command.make("refresh", {}, () => Effect.gen(function* () {
  const verbose = yield* VerboseFlag;
  const office = yield* commandOffice;

  yield* withReporter("refresh", office, reporter => Effect.gen(function* () {
    yield* updatePackages(office, reporter.stage("Remote packages", { key: "packages" }), { apply: false });
    yield* refreshSkills(yield* commandOffice, reporter.stage("Skills", { key: "skills" }));
    const stage = reporter.stage("Repositories and packages", { key: "sync" });
    const synced = yield* commandOffice;

    yield* finishSync(stage, yield* sync(synced, { stage, verbose }));
    const status = yield* plainPromise(() => runReader(office.dir, ["--finish-refresh", office.dir, verbose ? "verbose" : ""]));

    if (status !== 0) return yield* new OfficeError({ message: "refresh did not complete with the installed package set" });
  }), { verbose });
})).pipe(
  Command.withDescription("update tracked package pins and the office.lock commits of untracked package refs, run office skills update when the skills package is selected, run a full sync, start services with ordinary up, then check office health"),
  Command.withShortDescription("update package pins, run office skills update, sync fully, start services with ordinary up, then check"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
