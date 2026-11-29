import { Registry } from "@office/sdk";

/**
 * A seed declares a destination relative to the office and either text or a file or folder
 * in the adding package. A folder lays down every file under it, below `destination`.
 */
export type Seed = { destination: string; source: string; text?: never } | { destination: string; text: string; source?: never };

export const seeds = Registry.legacy<Seed>({
  id: "seeds",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["destination"],
    properties: {
      destination: { type: "string", minLength: 1 },
      source: { type: "string", minLength: 1 },
      text: { type: "string" },
    },
  },
  check({ source, text }) {
    if ((source === undefined) === (text === undefined)) throw new Error("source or text: give exactly one");
  },
});
