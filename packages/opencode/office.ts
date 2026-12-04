import { Effect, Result } from "effect";
import { Package, PackageError } from "@office/sdk";
import type { Lifecycle, Problem } from "@office/sdk";
import { mergedConfig, writeConfig, writtenConfig } from "./config.ts";
import { opencode } from "./handles.ts";

const merge = ({ office, entries }: Lifecycle) => mergedConfig(office.dir, entries(opencode.config));

const failure = (error: unknown) => new PackageError({ message: error instanceof PackageError ? error.message : `opencode.config: ${String(error)}` });

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(opencode.plugins);
    yield* ctx.registry(opencode.panels);
    yield* ctx.registry(opencode.config);
  }),
  sync: inputs => Effect.gen(function* () {
    const { text } = yield* merge(inputs);

    yield* writeConfig(inputs.machineData, text);
  }).pipe(Effect.mapError(failure)),
  check: inputs => Effect.gen(function* () {
    const configured = inputs.entries(opencode.config);
    const problems: Array<Problem> = [];

    if (configured.length === 0 && (yield* writtenConfig(inputs.machineData)) === undefined) {
      return problems;
    }
    const merged = yield* Effect.result(merge(inputs));

    if (Result.isFailure(merged)) {
      return [{ level: "failed", message: merged.failure.message } satisfies Problem];
    }
    const { text, leftOut } = merged.success;

    for (const { entry, file, block } of leftOut) {
      const because = block === undefined
        ? "sets it"
        : `sets ${block}, which OpenCode reads as one block; add ${entry.value.key.slice(block.length + 1)}: ${JSON.stringify("value" in entry.value ? entry.value.value : entry.value.path)} to it`;

      problems.push({ level: "warning", message: `opencode.config: ${entry.value.key} from the ${entry.owner} package is left out: ${file} ${because}` });
    }

    if (inputs.office.mode === "host") {
      for (const entry of configured) {
        problems.push({ level: "warning", message: `opencode.config: ${entry.value.key} from the ${entry.owner} package reaches no server: opencode.managed is off` });
      }
    } else if ((yield* writtenConfig(inputs.machineData)) !== text) {
      problems.push({ level: "warning", message: "opencode.config: the managed server's config entries changed since the last sync; run office sync, then office up" });
    }

    return problems;
  }).pipe(Effect.mapError(failure)),
});
