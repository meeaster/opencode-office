import { Schema } from "effect";
import { Registry } from "@office/sdk";

const Text = Schema.String.check(Schema.isMinLength(1));

const Repository = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  url: Text,
  ref: Schema.optionalKey(Text),
  description: Schema.optionalKey(Text),
});

export type Repository = typeof Repository.Type;

export const references = Registry.define({ id: "references", schema: Repository, key: r => r.name });
