import { Schema } from "effect";
import { Registry } from "@office/core/sdk";

export const Name = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/));

/** The office's own environment declarations, including when no store is configured yet. */
export const officeEnvironment = Registry.define({
  id: "secrets.office-environment",
  key: () => "office",
  schema: Schema.Struct({ file: Schema.optionalKey(Schema.String), names: Schema.Array(Name) }),
});
