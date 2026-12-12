import { resolve } from "node:path";
import { Console, Effect, Result, Schema } from "effect";

import { divertStdout } from "./command-stdout.ts";
import { commandWords, packageRoute } from "./command-table.ts";
import { dispatchGathered, packageHelp } from "./direct-commands.ts";
import { cliLayer } from "./lib/services.ts";
import { traced } from "./lib/traced.ts";
import { OfficeError } from "./office-error.ts";
import { untilSignal } from "./report/signals.ts";
import type { Installation } from "./project/receipt.ts";
import { evaluateProject, runtimePolicyOffice } from "./typed-gather.ts";

type Invocation = { dir: string; args: Array<string>; launcherRevision?: string };

// The launcher and installed CLI can be different releases. Only share plain protocol data.
const isVerified = Schema.is(Schema.Struct({
  protocol: Schema.Literal(1),
  installation: Schema.Struct({
    root: Schema.String,
    minimumReleaseAgeHours: Schema.Int,
    graph: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    coreRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
    collections: Schema.mutable(Schema.Array(Schema.Struct({
      name: Schema.String, folder: Schema.String, version: Schema.String,
      peers: Schema.Record(Schema.String, Schema.String),
      manifest: Schema.String,
      commit: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(Schema.String),
    }))),
  }),
}));

const commands = Effect.promise(() => import("./commands/office.ts"));

// Consent precedes gathering, so validate it with setup's actual flags before running any installer.
const setupConsent = Effect.fnUntraced(function* (words: ReadonlyArray<string>) {
  const { Command } = yield* Effect.promise(() => import("effect/cli"));
  const { setupCommand } = yield* Effect.promise(() => import("./commands/setup.ts"));
  let authorized = false;
  const check = Command.withHandler(setupCommand, ({ installDeps }) => Effect.sync(() => { authorized = installDeps; }));
  const cli = Command.make("office").pipe(Command.withSubcommands([check]));
  yield* Command.runWith(cli, { version: "" })(words).pipe(
    Effect.catchTag("ShowHelp", () => Effect.fail(new OfficeError({ message: "Check the setup arguments before installing dependencies" }))),
  );
  return { installDeps: authorized };
});

const dispatch = Effect.fnUntraced(function* ({ dir, args, launcherRevision }: Invocation, handoff?: unknown) {
  const line = commandWords(args);
  if (Result.isFailure(line)) {
    return yield* new OfficeError({ message: line.failure });
  }
  const { words } = line.success;
  if (words[0] === "applied" || words[0] === "up") {
    const { runApplied } = yield* Effect.promise(() => import("./typed-publication/dispatch.ts"));
    yield* runApplied(dir, words);
    return Number(process.exitCode ?? 0);
  }
  let verified: Installation | undefined;
  if (handoff !== undefined) {
    if (!isVerified(handoff)) {
      return yield* new OfficeError({ message: "Invalid launcher installation protocol; update the launcher" });
    }
    verified = handoff.installation;
    const core = verified.collections.find(target => target.name === "@office/core");
    if (verified.root !== dir || core?.commit !== verified.coreRevision || core.folder !== resolve(import.meta.dir, "..")) {
      return yield* new OfficeError({ message: "Launcher installation does not match this project and core; run office install" });
    }
  }
  const route = packageRoute(line.success);
  const rootHelp = words.every(word => word === "-h" || word === "--help") || (words.length === 1 && words[0] === "help");
  const action = words.find(word => !word.startsWith("-"));
  if (!route && !rootHelp && action && !(yield* commands).supportsProjectCommand(action)) {
    return yield* new OfficeError({ message: `${action} is not supported by the installed project CLI` });
  }

  const options = words.includes("--") ? words.slice(0, words.indexOf("--")) : words;
  const help = options.some(word => word === "--help" || word === "-h");
  if (!route && (action === "instructions" || action === "env" || action === "typecheck" || (help && (action === "setup" || action === "pin")))) {
    yield* (yield* commands).runProjectCommand(args, dir, launcherRevision);
    return Number(process.exitCode ?? 0);
  }

  if (!route && action === "sync" && options.includes("--release-machine")) {
    return yield* new OfficeError({ message: "sync --release-machine requires the launcher’s recorded machine state" });
  }

  const observing = !route && !help && action !== undefined && ["plan", "sync", "setup", "refresh"].includes(action);
  const setup = observing && action === "setup" ? yield* setupConsent(words) : undefined;
  const restore = yield* divertStdout;
  if (words.length === 1 && words[0] === "pin") {
    const office = yield* runtimePolicyOffice(dir, verified);
    yield* restore;
    const { pin } = yield* Effect.promise(() => import("./commands/pin.ts"));
    yield* Effect.forEach(yield* pin(office), line => Console.log(line), { discard: true });
    return 0;
  }
  if (route || rootHelp) {
    const { office, gather } = yield* evaluateProject(dir, undefined, verified);
    if (route) {
      const result = yield* dispatchGathered(office, gather, words, restore);
      if (!result.found) {
        yield* Console.error((yield* commands).unknownCommandText(words, ""));
        return 2;
      }
    } else {
      yield* restore;
      yield* (yield* commands).runProjectCommand(["--help"], dir, launcherRevision);
      const lines = packageHelp(gather);
      if (lines.length) {
        yield* Console.log(["", "Package commands:", ...lines].join("\n"));
      }
    }
    return Number(process.exitCode ?? 0);
  }

  const { Desired, evaluateDesired } = yield* Effect.promise(() => import("./desired.ts"));
  const { writeDesired } = yield* Effect.promise(() => import("./inspection.ts"));
  const project = yield* evaluateDesired(dir, observing, setup, verified).pipe(
    Effect.tapError(() => observing ? writeDesired(dir, { ok: false, phase: action === "plan" ? "plan" : "sync" }) : Effect.void),
  );
  yield* restore;
  yield* (yield* commands).runProjectCommand(words, dir, launcherRevision).pipe(
    Effect.provideService(Desired, project),
    Effect.tapError(() => observing && action !== "plan" ? writeDesired(dir, { ok: false, phase: "sync" }) : Effect.void),
  );

  return Number(process.exitCode ?? 0);
});

/** Called once by the launcher in a fresh, authorized project worker. */
export function main(input: Invocation, verified?: unknown): Promise<number> {
  const run = Effect.gen(function* () {
    const { exit } = yield* untilSignal(dispatch(input, verified));
    return yield* exit;
  });
  return Effect.runPromise(traced(run).pipe(
    Effect.scoped,
    Effect.catch(error => Console.error(`office: ${error.message}`).pipe(Effect.as(1))),
    Effect.provide(cliLayer),
  ));
}
