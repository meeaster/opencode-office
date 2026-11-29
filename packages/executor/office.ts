import { Console, Effect, Schema } from "effect";
import { type Entries, type ExecutorAccess, Package, PackageError, type Problem } from "@office/sdk";

import { executor } from "./handles.ts";
import { adoptCatalog } from "./catalog.ts";
import { deploy, frameworkProblems, type Reporting } from "./deploy.ts";
import { appFolders } from "./inventory.ts";
import { ready } from "./ready.ts";
import { recordContributed, sessionText } from "./session.ts";

const settings = Schema.Struct({
  catalog_apps: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))).check(Schema.isUnique()).annotate({
    description: "Official Executor catalog apps, by catalog ID, that office apps deploy and office up install when missing",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

type Settings = typeof settings.Type;

/** The office's Executor, or a failure naming what is missing. */
const required = (access: ExecutorAccess | undefined) => access === undefined
  ? Effect.fail(new PackageError({ message: "the office has no Executor token, so the executor package can't reach Executor; office setup saves the office's key" }))
  : Effect.succeed(access);

/** Every app source of the office, checked from files alone before any request. */
const inventory = ({ office, settings, entries }: { office: { dir: string }; settings: Settings; entries: Entries }) => appFolders(office.dir, settings.catalog_apps, entries(executor.apps));

const terminal = (verbose: boolean): Reporting => ({ line: text => Console.log(text), progress: text => verbose ? Console.error(text) : Effect.void, verbose });

const usage = (command: string) => new PackageError({ message: `usage: office ${command}` });

export default Package.define({
  settings,
  commands: {
    "apps deploy": {
      summary: "Install missing catalog apps and deploy changed Executor apps: the office's executor-apps/ and those packages offer",
      usage: "[--verbose]",
      run: inputs => Effect.gen(function* () {
        const { settings, args } = inputs;

        if (args.length > 1 || (args.length === 1 && args[0] !== "--verbose")) return yield* usage("apps deploy [--verbose]");

        const access = yield* required(inputs.executor);

        yield* Console.log(yield* deploy(access, yield* inventory(inputs), settings.catalog_apps, terminal(args[0] === "--verbose")));
      }),
    },
    "apps adopt": {
      summary: "Copy an installed catalog app's source into executor-apps/<catalog-id>",
      usage: "<catalog-id>",
      run: inputs => Effect.gen(function* () {
        const { office, settings, args } = inputs;

        if (args.length !== 1) return yield* usage("apps adopt <catalog-id>");

        const access = yield* required(inputs.executor);

        yield* Console.log(yield* adoptCatalog(office.dir, settings.catalog_apps, args[0], access, yield* inventory(inputs)));
      }),
    },
  },
  setup: ctx => ctx.registry(executor.apps),
  sync: ({ office, entries }) => recordContributed(office.dir, entries(executor.apps)),
  session: ({ office, settings }) => sessionText(office.dir, settings.catalog_apps),
  up: inputs => Effect.gen(function* () {
    const folders = yield* inventory(inputs);
    const access = yield* required(inputs.executor);
    const lines: string[] = [];

    yield* ready(access);
    lines.push(yield* deploy(access, folders, inputs.settings.catalog_apps, { line: text => Effect.sync(() => { lines.push(text); }), progress: () => Effect.void, verbose: false }));

    return lines;
  }),
  check: inputs => Effect.gen(function* () {
    // Without a token there is nothing to compare: office check reports the missing token itself.
    if (inputs.executor === undefined) return [];
    const access = inputs.executor;

    return yield* inventory(inputs).pipe(
      Effect.flatMap(folders => frameworkProblems(access, folders, inputs.settings.catalog_apps)),
      Effect.map(({ version, problems }): Problem[] => problems.length === 0 ? [] : [{ level: "failed", message: `Executor serves apps@${version}: ${problems.join("; ")}; run office apps deploy` }]),
      Effect.catch(error => Effect.succeed<Problem[]>([{ level: "failed", message: `Executor apps: ${error.message}` }])),
    );
  }),
});
