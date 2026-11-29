import { Registry } from "@office/sdk";

export type Tool = { name: string; readOnly: boolean };

export type App = { app: string; tools: Tool[] };

export const mockExecutor = {
  apps: Registry.legacy<App>({
    id: "mock-executor.apps",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["app", "tools"],
      properties: {
        app: { type: "string" },
        tools: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "readOnly"],
            properties: { name: { type: "string" }, readOnly: { type: "boolean" } },
          },
        },
      },
    },
    key: entry => entry.app,
  }),
};
