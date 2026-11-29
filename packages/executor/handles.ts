import { Registry } from "@office/sdk";

/** An app a package offers: a folder of its own holding the app's `package.json`. */
export type App = { directory: string };

export const executor = {
  apps: Registry.define<App>({
    id: "executor.apps",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["directory"],
      properties: { directory: { type: "string", minLength: 1 } },
    },
  }),
};
