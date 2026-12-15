import { homedir } from "node:os";
import { Config, Effect, Result } from "effect";
import { Package, PackageError } from "@office/core/sdk";
import type { Lifecycle, Problem, SyncInputs } from "@office/core/sdk";
import { readAppliedSettings } from "@office/core/sdk/applied-settings";
import { systemd } from "@office/core/systemd/handles";
import { serverUnit, validateServer } from "./server.ts";
import { cron } from "@office/core/cron/handles";
import { mise } from "@office/core/mise-integration/handles";
import { tools } from "@office/core/tools/handles";
import { mergedConfig, writeConfig, writtenConfig } from "./config.ts";
import { commands } from "./commands.ts";
import { contextCommand, summary, usage } from "./context/command.ts";
import { opencode } from "./handles.ts";
import { describeIgnoredSkills, ignoredFolders, ignoredSkills } from "./plugin/ignored-skills.ts";
import { preparePlugins } from "./typed-delivery.ts";
import { runtimeChecks } from "./runtime-checks.ts";
import { deliveryChecks } from "./delivery-checks.ts";
import { officeEntries } from "./ownership.ts";
import { installPanels } from "./panels.ts";
import { Settings } from "./settings.ts";
import { installWindowsDesktop, windowsDesktopProblems } from "./windows-desktop.ts";

const merge = ({ office, entries }: Lifecycle<typeof Settings.Type>) => mergedConfig(office.dir, entries(opencode.config));

const failure = (error: unknown) => new PackageError({ message: error instanceof PackageError ? error.message : `opencode.config: ${String(error)}` });

export default Package.define({
  settings: Settings,
  host: { path: ["~/.opencode/bin"], env: { OPENCODE_DISABLE_AUTOUPDATE: "1" } },
  requireResolved: validateServer,
  onboard: ({ settings }) => Effect.succeed({ nextSteps: settings.server ? ["Pair your browser or the OpenCode app: office opencode pair", "Connect a model provider in OpenCode: /connect, then /models"] : [] }),
  commands: {
    ...commands,
    "opencode context": { summary, usage, result: contextCommand },
  },
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.server) {
      yield* ctx.providers.require("systemd", "server");
      yield* ctx.providers.require("cron", "server");
      yield* cron.jobs.add(ctx, { name: "upgrade", schedule: "30 7 * * *", script: "scripts/upgrade.sh" });
      yield* systemd.userUnits.add(ctx, yield* serverUnit(ctx.settings.server));
    }
    if (ctx.settings.executor_app) {
      yield* ctx.providers.require("executor", "executor_app");
    }
    yield* ctx.registry(opencode.plugins);
    yield* ctx.registry(opencode.panels);
    yield* ctx.registry(opencode.config);
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    yield* mise.installs.add(ctx, {
      name: "install",
      destination: "~/.opencode/bin/opencode",
      ready: "~/.opencode/bin/opencode",
      executable: true,
      script: "scripts/install.ts",
      description: "OpenCode",
    });
  }),
  prepareSync: inputs => Effect.gen(function* () {
    const plugins = yield* preparePlugins(inputs);
    return { publish: (published: SyncInputs<typeof Settings.Type>) => Effect.gen(function* () {
      const { text } = yield* merge(published);
      yield* writeConfig(published.machineData, text);
      const lines = [...yield* published.updateExcluded({ add: plugins.paths.map(path => path + "/") })];
      lines.push(...yield* plugins.deliver());
      yield* published.exclude(yield* officeEntries(published.office));
      lines.push(...yield* installPanels(published));
      return lines;
    }).pipe(Effect.mapError(failure)) };
  }).pipe(Effect.mapError(failure)),
  up: ({ office, settings }) => settings.windows_desktop === true ? installWindowsDesktop(office.dir) : Effect.succeed([]),
  check: inputs => Effect.gen(function* () {
    const configured = inputs.entries(opencode.config);
    const problems: Array<Problem> = inputs.settings.windows_desktop === true ? yield* windowsDesktopProblems(inputs.office.dir) : [];

    problems.push(...yield* deliveryChecks(inputs), ...yield* runtimeChecks(inputs));
    const applied = yield* readAppliedSettings(inputs.office.dir, "opencode").pipe(
      Effect.catchIf(error => error.problem === "missing-snapshot", () => Effect.succeed(undefined)),
      Effect.mapError(error => new PackageError({ message: error.message })),
    );
    const home = yield* Config.String("HOME").pipe(Effect.orElseSucceed(() => homedir()));
    const hidden = yield* ignoredSkills(inputs.office.dir, ignoredFolders(applied), home);

    for (const line of describeIgnoredSkills(hidden, home)) {
      problems.push({ level: "passed", message: `ignored skill folders: ${line}` });
    }

    if (configured.length === 0 && (yield* writtenConfig(inputs.machineData)) === undefined) {
      return problems;
    }
    const merged = yield* Effect.result(merge(inputs));

    if (Result.isFailure(merged)) {
      return [...problems, { level: "failed", message: merged.failure.message } satisfies Problem];
    }
    const { text, leftOut } = merged.success;

    for (const { entry, file, block } of leftOut) {
      const because = block === undefined
        ? "sets it"
        : `sets ${block}, which OpenCode reads as one block; add ${entry.value.key.slice(block.length + 1)}: ${JSON.stringify("value" in entry.value ? entry.value.value : entry.value.path)} to it`;

      problems.push({ level: "warning", message: `opencode.config: ${entry.value.key} from the ${entry.owner} package is left out: ${file} ${because}` });
    }

    if ((yield* writtenConfig(inputs.machineData)) !== text) {
      problems.push({ level: "warning", message: "opencode.config: the managed server's config entries changed since the last sync; run office sync, then office up" });
    }

    return problems;
  }).pipe(Effect.mapError(failure)),
});
