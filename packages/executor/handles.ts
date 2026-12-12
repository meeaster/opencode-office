import { Schema } from "effect";
import { Registry } from "@office/core/sdk";

const App = Schema.Struct({ directory: Schema.String.check(Schema.isMinLength(1)) });

/** An app a package offers: a folder of its own holding the app's `package.json`. */
export type App = typeof App.Type;

export const executor = {
  apps: Registry.define({ id: "executor.apps", schema: App }),
};
