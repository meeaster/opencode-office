import { Console, Effect, Redacted, Result } from "effect";
import { Package, PackageError } from "@office/core/sdk";
import { secrets } from "@office/core/secrets/handles";
import type { Entries, OnboardInputs, PackageInputs, Problem } from "@office/core/sdk";

import { credentials, ensureKey, publish } from "./auth.ts";
import { access, localKey } from "./client.ts";
import { pointer } from "./connection.ts";
import { executor } from "./handles.ts";
import { adoptCatalog, organizationPath } from "./catalog.ts";
import { deploy, frameworkProblems } from "./deploy.ts";
import type { Reporting } from "./deploy.ts";
import { appFolders } from "./inventory.ts";
import { guardVersion, recordVersion } from "./version.ts";
import { ready } from "./ready.ts";
import { recordContributed } from "./record.ts";
import { settingsSchema } from "./settings.ts";
import type { Settings } from "./settings.ts";

type Inputs = PackageInputs<Settings> & { entries: Entries };

const required = Effect.fnUntraced(function* ({ machineData, settings }: Inputs) {
  const { url, envFile } = pointer(machineData, settings.port);
  const key = yield* localKey(envFile);
  if (!key) {
    return yield* new PackageError({ message: "Executor key missing; run office executor setup" });
  }
  return access({ url, ...key });
});

/** Every app source of the office, checked from files alone before any request. */
const inventory = ({ office, settings, entries }: { office: { dir: string }; settings: Settings; entries: Entries }) => appFolders(office.dir, settings.catalog_apps, entries(executor.apps));

const deploymentRules = ({ entries, office }: Inputs) => ({
  modules: new Map(entries(executor.generatedModules).map(({ value }) => [value.path, value.render(office)])),
  links: new Map(entries(executor.accountLinks).map(({ value }) => [value.requirement, value.matchesLabel])),
});

const terminal = (verbose: boolean): Reporting => ({ line: text => Console.log(text), progress: text => verbose ? Console.error(text) : Effect.void, verbose });

const usage = (command: string) => new PackageError({ message: `usage: office ${command}` });

const reconcile = Effect.fnUntraced(function* (inputs: Inputs & { compose?: string }, setup?: { email?: string; prompt?: OnboardInputs<Settings> }) {
  const { settings, machineData } = inputs;
  const { url } = pointer(machineData, settings.port);
  yield* ready(access({ url }));
  if (!setup) {
    yield* recordVersion(inputs);
  }
  const key = yield* ensureKey(inputs, setup);
  yield* publish(inputs);
  if (!key) {
    return ["Executor needs an office key; office setup will create it, or run office executor setup separately"];
  }
  // During office setup, up already deployed with any working key.
  if (setup?.prompt && key.reused) {
    return [];
  }
  const lines: Array<string> = key.createdOwner ? [
    `Review and commit ${settings.owner_store} with .sops.yaml so authorized clones can create their own Executor key.`,
    "Run office executor credentials in your terminal to reveal the owner login.",
  ] : [];
  const reporting: Reporting = {
    line: text => Effect.sync(() => {
      if (!setup?.prompt || text.includes(": connect its ")) {
        lines.push(text);
      }
    }),
    progress: text => setup?.prompt?.progress(text) ?? Effect.void,
    verbose: false,
  };
  const summary = yield* deploy(access({ url, token: key.token }), yield* inventory(inputs), settings.catalog_apps, reporting, deploymentRules(inputs));
  if (!setup?.prompt) {
    lines.push(summary);
  }
  return lines;
});

const dashboard = ({ machineData, settings }: Inputs) => `Executor dashboard: ${pointer(machineData, settings.port).url}`;

export default Package.define({
  namespace: "executor",
  settings: settingsSchema,
  commands: {
    "executor setup": {
      summary: "Recover the local key or create an encrypted owner login for a fresh Executor, then deploy apps",
      usage: "[--owner-email <email>]",
      run: inputs => Effect.gen(function* () {
        const { args } = inputs;
        if (args.length && (args.length !== 2 || args[0] !== "--owner-email")) {
          return yield* usage("executor setup [--owner-email <email>]");
        }
        for (const line of yield* reconcile(inputs, { email: args[1] })) {
          yield* Console.log(line);
        }
        yield* Console.log(dashboard(inputs));
      }),
    },
    "executor credentials": {
      summary: "Reveal the stored encrypted owner login, even offline",
      usage: "[--password-only]",
      result: inputs => Effect.gen(function* () {
        const { args } = inputs;
        if (args.length && (args.length !== 1 || args[0] !== "--password-only")) {
          return yield* usage("executor credentials [--password-only]");
        }
        const { email, password } = yield* credentials(inputs);
        const value = Redacted.value(password);
        return args.length ? { exact: value } : `${dashboard(inputs)}\nEmail: ${email}\nPassword: ${value}\nStored credentials; not a live password verification.`;
      }),
    },
    "apps deploy": {
      summary: "Install missing catalog apps and deploy changed Executor apps: the office's executor-apps/ and those packages offer",
      usage: "[--verbose]",
      run: inputs => Effect.gen(function* () {
        const { settings, args } = inputs;

        if (args.length > 1 || (args.length === 1 && args[0] !== "--verbose")) {
          return yield* usage("apps deploy [--verbose]");
        }

        const access = yield* required(inputs);

        yield* Console.log(yield* deploy(access, yield* inventory(inputs), settings.catalog_apps, terminal(args[0] === "--verbose"), deploymentRules(inputs)));
      }),
    },
    "apps adopt": {
      summary: "Copy an installed catalog app's source into executor-apps/<catalog-id>",
      usage: "<catalog-id>",
      run: inputs => Effect.gen(function* () {
        const { office, settings, args } = inputs;

        if (args.length !== 1) {
          return yield* usage("apps adopt <catalog-id>");
        }

        const access = yield* required(inputs);

        yield* Console.log(yield* adoptCatalog(office.dir, settings.catalog_apps, args[0], access, yield* inventory(inputs)));
      }),
    },
  },
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(executor.apps);
    yield* ctx.registry(executor.generatedModules);
    yield* ctx.registry(executor.accountLinks);
    yield* secrets.stores.add(ctx, { path: ctx.settings.owner_store });
  }),
  requireResolved: inputs => Effect.gen(function* () {
    if (inputs.phase === "up") {
      yield* guardVersion(inputs);
    }
  }),
  sync: inputs => Effect.gen(function* () {
    yield* recordContributed(inputs.office.dir, yield* inventory(inputs));
  }),
  up: inputs => reconcile(inputs),
  onboard: inputs => Effect.gen(function* () {
    yield* inputs.progress("checking Executor and its office key");
    const lines = yield* reconcile(inputs, { prompt: inputs });
    return { nextSteps: [dashboard(inputs), ...lines] };
  }),
  check: inputs => Effect.gen(function* () {
    const { url, envFile } = pointer(inputs.machineData, inputs.settings.port);
    const key = yield* localKey(envFile);
    const executor = access({ url, ...key }, true);
    const health = yield* Effect.result(executor.request("GET", "/health", undefined, { timeout: 5000 }));
    if (Result.isFailure(health)) {
      return [{ level: "failed", message: `Executor not ready: ${health.failure.message}` }];
    }
    const reports: Array<Problem> = [{ level: "passed", message: "Executor ready" }];
    if (!key) {
      reports.push({ level: "failed", message: "Executor key missing; run office executor setup" });
      return reports;
    }
    const base = yield* Effect.result(organizationPath(executor));
    if (Result.isFailure(base)) {
      reports.push({ level: "failed", message: `Executor key: ${base.failure.message}${key.override ? "" : "; run office executor setup"}` });
      return reports;
    }
    reports.push({ level: "passed", message: "Executor key works" });

    const apps = yield* Effect.result(inventory(inputs).pipe(
      Effect.flatMap(folders => frameworkProblems(executor, folders, inputs.settings.catalog_apps, base.success)),
    ));
    if (Result.isFailure(apps)) {
      reports.push({ level: "failed", message: `Executor apps: ${apps.failure.message}` });
    } else if (apps.success.problems.length) {
      reports.push({ level: "failed", message: `Executor serves apps@${apps.success.version}: ${apps.success.problems.join("; ")}; run office apps deploy` });
    }
    return reports;
  }),
});
