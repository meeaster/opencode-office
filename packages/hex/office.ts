import { join } from "node:path";
import { Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { mise } from "@office/core/mise-integration/handles";
import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import type { Problem } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { settingsSchema } from "./settings.ts";

const lab = "opencode-in-wsl";

/** The last line of `text` with something on it; Hex prints its GPU probe's lines before its own. */
const lastLine = (text: string) => text.split(/[\r\n]+/).map(line => line.trim()).filter(line => line !== "").at(-1);

/**
 * Runs the delivered launcher with `args` and returns what it printed. The launcher owns the rule
 * for reaching Hex: a failure is its own line, such as Hex missing from this Windows user, or Hex's.
 */
export const hex = Effect.fn("hex.run")(function* (dir: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const launcher = join(dir, ".office/packages/hex/bin/hex");

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(ChildProcess.make("/bin/bash", [launcher, ...args], { detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
    const [stdout, stderr, code] = yield* Effect.all([
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode,
    ], { concurrency: "unbounded" });

    if (code !== 0) {
      return yield* new PackageError({ message: lastLine(stderr) ?? lastLine(stdout) ?? `hex ${args.join(" ")} exited ${code}` });
    }

    return stdout;
  })).pipe(Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message }))));
});

/** What check says of `hex labs list`'s table (name, on/off, audience, description) when the owner wants the switch on. */
export function labProblems(list: string): Array<Problem> {
  const state = new RegExp(`^${lab}\\s+(on|off)\\b`, "m").exec(list)?.[1];

  if (state === undefined) {
    return [{ level: "warning", message: `this Hex has no ${lab} Labs switch, so it can't use the office's OpenCode server in WSL; update Hex` }];
  }

  return state === "off" ? [{ level: "warning", message: `Hex's ${lab} Labs switch is off, so Hex on Windows doesn't use the office's OpenCode server; office up turns it on` }] : [];
}

// The fields used from `hex model list --json`'s versioned reply; Hex adds others.
const ModelList = Schema.fromJsonString(Schema.Struct({
  status: Schema.Literal("models"),
  models: Schema.Array(Schema.Struct({ id: Schema.String, selected: Schema.Boolean })),
}));

/** Hex's models, each with whether it is the selected one. */
const models = Effect.fn("hex.models")(function* (dir: string) {
  const text = yield* hex(dir, ["model", "list", "--json"]);

  return (yield* Schema.decodeUnknownEffect(ModelList)(text).pipe(
    Effect.mapError(error => new PackageError({ message: `hex model list --json answered what this package doesn't read: ${error.message}` })),
  )).models;
});

/** What check says when the setting names `model` and Hex lists `list`. */
export function modelProblems(model: string, list: ReadonlyArray<{ id: string; selected: boolean }>): Array<Problem> {
  if (!list.some(item => item.id === model)) {
    return [{ level: "warning", message: `Hex has no model ${model}; run hex model list for the ids` }];
  }

  const selected = list.find(item => item.selected)?.id ?? "none";

  return selected === model ? [] : [{ level: "warning", message: `Hex's selected model is ${selected}, not ${model}; office up installs and selects it (a download Hex finishes in the background)` }];
}

export default Package.define({
  settings: settingsSchema,
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    yield* mise.installs.add(ctx, {
      name: "install",
      description: "The hex launcher for Windows Hex",
      destination: "~/.local/bin/hex",
      ready: "~/.local/bin/hex",
      executable: true,
      script: "scripts/install.ts",
    });
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
  }),
  up: ({ office, settings }) => Effect.gen(function* () {
    const lines: Array<string> = [];

    if (settings.opencode_in_wsl) {
      lines.push(lastLine(yield* hex(office.dir, ["labs", "on", lab])) ?? `turned ${lab} on`);
    }

    if (settings.model !== undefined) {
      const selected = (yield* models(office.dir)).find(item => item.selected)?.id;

      // Hex refuses an id it doesn't know before downloading anything, in its own words.
      if (selected !== settings.model) {
        lines.push(lastLine(yield* hex(office.dir, ["model", "install", settings.model])) ?? `hex model install ${settings.model}`);
      }
    } else if (lines.length === 0) {
      yield* hex(office.dir, ["--version"]);
    }

    return lines;
  }),
  check: ({ office, settings }) => Effect.gen(function* () {
    const problems: Array<Problem> = [];

    if (settings.opencode_in_wsl) {
      problems.push(...labProblems(yield* hex(office.dir, ["labs", "list"])));
    }

    if (settings.model !== undefined) {
      problems.push(...modelProblems(settings.model, yield* models(office.dir)));
    } else if (!settings.opencode_in_wsl) {
      yield* hex(office.dir, ["--version"]);
    }

    return problems;
  }).pipe(Effect.catchTag("PackageError", error => Effect.succeed([{ level: "warning" as const, message: error.message }]))),
});