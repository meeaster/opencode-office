import { Config, Console, Effect } from "effect";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { PackageError } from "@office/core/sdk";
import type { Command } from "@office/core/sdk";
import { contributedAssets } from "./assets.ts";
import { opencode } from "./handles.ts";
import { guiDev } from "./gui.ts";
import { inspectProject } from "./inspect.ts";
import { planWithdrawal } from "./typed-delivery.ts";
import { planPanelWithdrawal } from "./panels.ts";
import { pair } from "./pair.ts";
import { contextReport } from "./probe.ts";
import { clientLayer, managedConnection } from "./request.ts";
import type { Settings } from "./settings.ts";
import { sessionInstructions } from "./session-instructions.ts";
import { upgrade } from "./upgrade.ts";

const usage = (syntax: string) => new PackageError({ message: `usage: office opencode ${syntax}` });

function valuesFor(args: ReadonlyArray<string>, flag: string, syntax: string) {
  return Effect.try({
    try: () => parseArgs({ args: [...args], options: { [flag]: { type: "string", multiple: true } } }).values[flag] ?? [],
    catch: () => usage(syntax),
  });
}

export const commands = {
  "opencode upgrade": { summary: "Screen a native OpenCode update and apply the synced server upgrade policy", run: upgrade },
  "opencode withdraw": {
    summary: "Remove this office's delivered plugins, retained assets, panels and Git exclusions before deselecting OpenCode",
    result: inputs => Effect.gen(function* () {
      const { office, args, entries } = inputs;
      if (args.length) {
        return yield* usage("withdraw");
      }
      const plan = yield* planWithdrawal(office, entries(opencode.plugins).map(row => row.owner));
      const removePanels = yield* planPanelWithdrawal(office, entries(opencode.panels).map(row => row.owner));
      const notes = yield* removePanels();
      yield* inputs.updateExcluded({ remove: plan.excluded });
      yield* plan.remove();
      return [...notes, "Withdrew OpenCode delivery."].join("\n");
    }),
  },
  "opencode inspect": {
    summary: "List office-local native config and plugin sources on disk (offline)", usage: "[folder]",
    result: ({ office, args, entries }) => Effect.gen(function* () {
      const words = args[0] === "--" ? args.slice(1) : args;
      if (words.length > 1 || (args[0] !== "--" && words[0]?.startsWith("-"))) {
        return yield* usage("inspect [folder]");
      }
      const assets = contributedAssets(entries);
      const base = yield* Config.String("OFFICE_CALLER_DIR").pipe(Config.withDefault(office.dir));
      return (yield* inspectProject(resolve(base, words[0] ?? "."), office, assets)).join("\n");
    }),
  },
  "opencode pair": {
    summary: "Print a one-time link for the OpenCode app or browser", usage: "[--origin <url>]",
    result: ({ office, settings, args }) => Effect.gen(function* () {
      const origins = yield* valuesFor(args, "origin", "pair [--origin <url>]");
      if (origins.length > 1 || (origins[0] !== undefined && !URL.canParse("/auth/connect", origins[0]))) {
        return yield* usage("pair [--origin <url>]");
      }
      return yield* pair(yield* managedConnection(office.name, settings.server), origins[0]);
    }).pipe(Effect.provide(clientLayer)),
  },
  "opencode gui dev": {
    summary: "Install a workspace panel on the desktop machine whenever its bundle changes", usage: "<package>",
    run: inputs => inputs.args.length === 1 ? guiDev(inputs, inputs.args[0]) : Effect.fail(usage("gui dev <package>")),
  },
  "opencode context probe": {
    summary: "Measure first-request tokens using real provider requests", usage: "--model <provider/model[#variant]> ...",
    run: ({ office, settings, args }) => Effect.gen(function* () {
      const models = yield* valuesFor(args, "model", "context probe --model <provider/model[#variant]> ...");
      if (!models.length) {
        return yield* usage("context probe --model <provider/model[#variant]> ...");
      }
      const folder = yield* Config.String("OFFICE_CALLER_DIR").pipe(Config.withDefault(office.dir));
      const report = yield* contextReport(managedConnection(office.name, settings.server), folder, models);
      yield* Console.log(report.text);
      if (report.failed) {
        yield* Effect.sync(() => { process.exitCode = 1; });
      }
    }).pipe(Effect.provide(clientLayer)),
  },
  "opencode instructions": {
    summary: "Print the instruction entries stored for a running session", usage: "--session <id>",
    result: ({ office, settings, args }) => Effect.gen(function* () {
      const sessions = yield* valuesFor(args, "session", "instructions --session <id>");
      if (sessions.length !== 1) {
        return yield* usage("instructions --session <id>");
      }
      return yield* sessionInstructions(yield* managedConnection(office.name, settings.server), sessions[0]);
    }).pipe(Effect.provide(clientLayer)),
  },
} satisfies Record<string, Command<typeof Settings.Type>>;
