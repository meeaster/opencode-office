import { Schema } from "effect";
import { Registry } from "@office/core/sdk";

const Tool = Schema.Struct({ name: Schema.String, readOnly: Schema.Boolean });

export type Tool = typeof Tool.Type;

const App = Schema.Struct({ app: Schema.String, tools: Schema.Array(Tool) });

export type App = typeof App.Type;

export const mockExecutor = {
  apps: Registry.define({ id: "mock-executor.apps", schema: App, key: entry => entry.app }),
};
