import { Schema } from "effect";
import { Registry } from "@office/core/sdk";

/**
 * A seed declares a destination relative to the office and either text or a file or folder
 * in the adding package. A folder lays down every file under it, below `destination`.
 */
export type Seed = { readonly destination: string; readonly source: string; readonly text?: never } | { readonly destination: string; readonly text: string; readonly source?: never };

const NonEmpty = Schema.String.check(Schema.isMinLength(1));

const Seed = Schema.Struct({
  destination: NonEmpty,
  source: Schema.optionalKey(NonEmpty),
  text: Schema.optionalKey(Schema.String),
}).pipe(Schema.refine((seed): seed is Seed => (seed.source === undefined) !== (seed.text === undefined), { message: "source or text: give exactly one" }));

export const seeds = Registry.define({ id: "seeds", schema: Seed });
