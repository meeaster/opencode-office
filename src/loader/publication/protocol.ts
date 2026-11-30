import { Schema } from "effect";
import { Change } from "../../lib/change.ts";

/** What the first process hands the evaluator: the staged candidate, the office.yaml it publishes (the office is read from it), and what to do. */
export const Admission = Schema.Struct({
  transaction: Schema.Struct({ dir: Schema.String, folder: Schema.String, original: Schema.String, lock: Schema.NullOr(Schema.String), installed: Schema.optionalKey(Schema.String) }),
  yaml: Schema.String,
  /** The candidate `packages:` section of office.lock, published with office.yaml (a Map, as an object here), decoded by `parsePackageLock`. */
  packages: Schema.Record(Schema.String, Schema.Unknown),
  validate: Schema.Array(Schema.String),
  rejected: Schema.Array(Schema.String),
  exclude: Schema.Boolean,
  apply: Schema.Boolean,
  tracked: Schema.Boolean,
});

export interface Admission extends Schema.Schema.Type<typeof Admission> {}

/**
 * Three outcomes: rejected before publishing (`published` false), published
 * and applied, or published with a failed application (FAILED lines). `recorded` is whether the
 * applied references file was written after install; without it no reference checkout is touched.
 * `stopped` is a package's sync function throwing: a full sync runs none of its later steps.
 * `committed`, the folders packages declare committed, and `excluded`, the paths their sync
 * functions exclude, are set only when the set was applied with every package loaded and no sync
 * function threw; without them the exclude block is left as it is, and a full sync runs no
 * packages' full-sync work. `fullSync`, set with `applied`, is whether a package of the applied set
 * declares full-sync work.
 */
export const Outcome = Schema.Struct({
  published: Schema.Boolean,
  recorded: Schema.optionalKey(Schema.Boolean),
  applied: Schema.optionalKey(Schema.String),
  fullSync: Schema.optionalKey(Schema.Boolean),
  stopped: Schema.optionalKey(Schema.Literals(["hook", "plugins"])),
  excluded: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  committed: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  lines: Schema.mutable(Schema.Array(Change)),
  rejected: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
});

export type Outcome = typeof Outcome.Type;
