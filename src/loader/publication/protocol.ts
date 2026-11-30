import { Schema } from "effect";
import { Change } from "../../lib/change.ts";
import type { Office } from "../../office.ts";
import type { LockedPackage } from "../../lock-schema.ts";
import type { Candidate } from "./install.ts";

export type Admission = {
  transaction: Candidate;
  office: Office;
  yaml: string;
  /** The candidate `packages:` section of office.lock, published with office.yaml (a Map, as an object here). */
  packages: Record<string, LockedPackage>;
  validate: string[];
  rejected: string[];
  exclude: boolean;
  apply: boolean;
  tracked: boolean;
};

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
