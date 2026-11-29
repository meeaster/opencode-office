import { Registry } from "@office/sdk";

export type Task = { name: string; script: string; description: string };

export type Install = Task & { destination: string; ready: string; executable: boolean };

/** A native task in a package's own mise file, such as `[tasks.stage-cli]`. */
export type MiseTask = { task: string };

export type Recipe = { name: string; setting: string; description: string; platforms: string[]; prepare?: string; verify?: string; bootstrap: string; ready: string[]; env: Record<string, string> };

const taskProperties = {
  name: { type: "string", pattern: "^[a-z][a-z0-9-]*$" },
  script: { type: "string", pattern: /^(?!.*(?:^|\/)\.\.(?:\/|$))[\w.-]+(?:\/[\w.-]+)*\.(sh|ts)$/.source },
  description: { type: "string", pattern: /^(?!.*[\r\n])(?=.*\S)[^\r\n]+$/.source },
};

const homePath = { type: "string", pattern: /^~\/(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/.source };
const strings = { type: "array", items: { type: "string" } };

export const mise = {
  tasks: Registry.define<Task>({
    id: "mise-integration.tasks",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "script", "description"],
      properties: taskProperties,
    },
    key: entry => entry.name,
    keyScope: "package",
  }),
  installs: Registry.define<Install>({
    id: "mise-integration.installs",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "script", "description", "destination", "ready", "executable"],
      properties: {
        ...taskProperties,
        script: { ...taskProperties.script, allOf: [{ pattern: "\\.ts$" }] },
        destination: homePath,
        ready: homePath,
        executable: { type: "boolean" },
      },
    },
    key: entry => entry.name,
    keyScope: "package",
  }),
  recipes: Registry.define<Recipe>({
    id: "mise-integration.recipes",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "setting", "description", "platforms", "bootstrap", "ready", "env"],
      properties: {
        name: { type: "string" },
        setting: { type: "string" },
        description: { type: "string" },
        platforms: strings,
        prepare: { type: "string" },
        verify: { type: "string" },
        bootstrap: { type: "string" },
        ready: strings,
        env: { type: "object", additionalProperties: { type: "string" } },
      },
    },
    key: entry => entry.name,
    keyScope: "package",
  }),
  /** The package's own mise task `name`, from its mise.toml beside its definition. */
  task(name: string): MiseTask {
    return { task: name };
  },
};
