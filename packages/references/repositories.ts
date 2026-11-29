import { Registry } from "@office/sdk";

export type Repository = { name: string; url: string; ref?: string; description?: string };

export const references = Registry.define<Repository>({
  id: "references",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["name", "url"],
    properties: {
      name: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
      url: { type: "string", minLength: 1 },
      ref: { type: "string", minLength: 1 },
      description: { type: "string", minLength: 1 },
    },
  },
  key: r => r.name,
});
