import { join } from "node:path";
import { markedIntegration } from "../../../sdk/mark.ts";
import { Effect } from "effect";
import type { IntegrationContext, PackageServices, SettingsSchema } from "../../../sdk/index.ts";
import { integrationSetup, isPackageFunction } from "./effect-definition.ts";
import { sdkDefault } from "./sdk.ts";

/** An integration as the loader runs it: its setup, adding as its package. */
export type Integration = { setup(ctx: IntegrationContext): Effect.Effect<void, Error, PackageServices> };

/** One optional provider of a package, by name without the scope, and its module inside the package. */
export type OptionalIntegration = { provider: string; module: string };

/** An integration that can't run, or whose module is malformed: names the provider and module. */
function problem({ provider, module }: OptionalIntegration, what: string) {
  return new Error(`integration @office/${provider} (${module}): ${what}`);
}

/** An integration whose module or setup threw: names the provider and module, and keeps what was thrown, `undefined` included, as its `cause`. */
function failure({ provider, module }: OptionalIntegration, what: string, cause: unknown) {
  return new Error(`integration @office/${provider} (${module}): ${what}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
}

export const importIntegrations = Effect.fn("integrations.importIntegrations")(function* (name: string, folder: string, active: ReadonlyArray<OptionalIntegration>) {
  return yield* Effect.forEach(active, integration => Effect.tryPromise({
    // Bun imports external TypeScript, as it does a definition.
    try: async () => sdkDefault(await import(join(folder, integration.module)), markedIntegration),
    catch: error => failure(integration, "its module failed to load", error),
  }).pipe(Effect.flatMap(loaded => {
    const malformed = "its default export must be the result of Package.integration from @office/core/sdk, with a setup function";
    if (loaded === undefined) {
      return Effect.fail(problem(integration, malformed));
    }

    // Read once: a getter could give a different function, or throw, on a second read.
    return Effect.try({
      try: () => {
        const setup = "setup" in loaded ? loaded.setup : undefined;

        return isPackageFunction<IntegrationContext<SettingsSchema["Type"]>>(setup) ? setup : undefined;
      },
      catch: error => failure(integration, "its setup failed", error),
    }).pipe(Effect.flatMap(setup => {
      if (setup === undefined) {
        return Effect.fail(problem(integration, malformed));
      }
      const run = integrationSetup(name, integration.provider, loaded, setup);

      return Effect.succeed<Integration>({ setup: ctx => run(ctx).pipe(Effect.mapError(error => failure(integration, "its setup failed", error))) });
    }));
  })));
});
