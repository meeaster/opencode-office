import { Schema } from "effect";
import { Registry } from "@office/core/sdk";

const taskFields = {
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  script: Schema.String.check(Schema.isPattern(/^(?!.*(?:^|\/)\.\.(?:\/|$))[\w.-]+(?:\/[\w.-]+)*\.(sh|ts)$/)),
  description: Schema.String.check(Schema.isPattern(/^(?!.*[\r\n])(?=.*\S)[^\r\n]+$/)),
};

const HomePath = Schema.String.check(Schema.isPattern(/^~\/(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/));
const Strings = Schema.Array(Schema.String);

const Task = Schema.Struct(taskFields);

export type Task = typeof Task.Type;

const Install = Schema.Struct({
  ...taskFields,
  script: taskFields.script.check(Schema.isPattern(/\.ts$/)),
  destination: HomePath,
  ready: HomePath,
  executable: Schema.Boolean,
});

export type Install = typeof Install.Type;

/** A native task in a package's own mise file, such as `[tasks.stage-cli]`. */
export type MiseTask = { task: string };

const Recipe = Schema.Struct({
  name: Schema.String,
  setting: Schema.String,
  description: Schema.String,
  platforms: Strings,
  prepare: Schema.optionalKey(Schema.String),
  verify: Schema.optionalKey(Schema.String),
  bootstrap: Schema.String,
  ready: Strings,
  env: Schema.Record(Schema.String, Schema.String),
});

export type Recipe = typeof Recipe.Type;

const Startup = Schema.Struct({ shell: Schema.Literal("zsh"), script: Schema.String.check(Schema.isPattern(/^[\w-]+\.zsh$/)) });

export type Startup = typeof Startup.Type;

export const mise = {
  startup: Registry.define({ id: "mise-integration.startup", schema: Startup, key: entry => entry.shell }),
  tasks: Registry.define({ id: "mise-integration.tasks", schema: Task, key: entry => entry.name, keyScope: "package" }),
  installs: Registry.define({ id: "mise-integration.installs", schema: Install, key: entry => entry.name, keyScope: "package" }),
  recipes: Registry.define({ id: "mise-integration.recipes", schema: Recipe, key: entry => entry.name, keyScope: "package" }),
  /** The package's own mise task `name`, from its mise.toml beside its definition. */
  task(name: string): MiseTask {
    return { task: name };
  },
};
