// A stand-in for the package's runtime, such as a bridge: it reads the settings the last sync
// applied, never office.ts, and prints what it would serve. Run it with `bun --no-install`; it
// imports `effect` from the office's own install.
import { dirname } from "node:path";
import { Console, Effect, Schema } from "effect";
import { officeRootOf, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { directConnectors } from "./routes.ts";

const Settings = Schema.Struct({
  routes: Schema.Struct({ gmail: Schema.String, calendar: Schema.String }),
  executor: Schema.Struct({ app: Schema.Boolean, name: Schema.String }),
});

const main = Effect.gen(function* () {
  const office = yield* officeRootOf(dirname(import.meta.path));
  const { routes, executor } = yield* readAppliedSettingsAs(office, "chatgpt-routing", Settings);

  yield* Console.log(JSON.stringify({ direct: directConnectors(routes), app: executor.app ? executor.name : null }));
});

await Effect.runPromise(main);
