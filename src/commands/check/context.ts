import { Effect, Schema } from "effect";

import { type AppliedState, appliedState } from "../../applied-settings.ts";
import { contributedAssets } from "../../features/opencode/assets.ts";
import { type PluginPlan, withPluginPlan } from "../../features/opencode/delivery.ts";
import type { Gathered } from "../../gather.ts";
import type { Office, Repository } from "../../office.ts";

/** A step whose any failure, a defect included, is a check's result. */
export const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

/** An error's message, or the value as text. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Prints one check; "warn" is shown but doesn't fail `office check`. */
export type Report = (ok: boolean | "warn", name: string, detail: string) => Effect.Effect<void>;

/** One check as `office check` prints it. */
export const checkLine = (ok: boolean | "warn", name: string, detail: string) => `${ok === "warn" ? "WARN" : ok ? "ok  " : "FAIL"} ${name}: ${detail}`;

/**
 * What one `office check` gathered, shared by every check: the packages with their plugin plan
 * (what they register now when the gathering is complete, else what the last sync applied),
 * `claims` only when the gathering is complete (what every package claims is known), and the
 * references to compare checkouts with: the gathering's, or with a package broken office.yaml's own.
 */
export type Context = { gathered: Gathered; loaded: PluginPlan; claims?: Gathered; references: readonly Repository[]; applied: AppliedState };

export const context = Effect.fn("check.context")(function* (office: Office, gathered: Gathered) {
  const assets = gathered.complete ? contributedAssets(gathered.entries) : undefined;

  return {
    gathered, loaded: yield* withPluginPlan(office, gathered.inventory, assets),
    claims: gathered.complete ? gathered : undefined,
    references: gathered.complete ? gathered.references : office.references,
    // Read once, for every report about what sessions get; check never writes it.
    applied: yield* appliedState(office),
  } satisfies Context;
});

/** A plugin as OpenCode's server lists it, with only the fields the check reads; one that failed to load can have no `id`. */
export const LoadedPlugin = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  source: Schema.Struct({ type: Schema.String, path: Schema.optionalKey(Schema.String) }),
  state: Schema.Struct({ status: Schema.String, error: Schema.optionalKey(Schema.String) }),
});

export interface LoadedPlugin extends Schema.Schema.Type<typeof LoadedPlugin> {}

/** A skill as OpenCode's server lists it. */
export const LoadedSkill = Schema.Struct({ id: Schema.String, path: Schema.String });

export interface LoadedSkill extends Schema.Schema.Type<typeof LoadedSkill> {}

/** The root session's skills and plugins as the server listed them. */
export type RootAnswer = { skills: readonly LoadedSkill[]; plugins: readonly LoadedPlugin[] };
