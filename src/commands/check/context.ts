import { join } from "node:path";
import { Effect, Schema } from "effect";

import { appliedState } from "../../applied-settings.ts";
import type { AppliedState } from "../../applied-settings.ts";
import type { DesiredProject } from "../../desired.ts";
import type { Gathered } from "../../gather.ts";
import type { Office } from "../../office.ts";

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

type Selection = Pick<DesiredProject, "access" | "origins">;
export type Context = { desired: Selection; gathered: Gathered; loaded: ReturnType<typeof typedPlan>; applied: AppliedState };

function typedPlan(gathered: Gathered) {
  const plugins = new Set<string>();
  const panels = new Map<string, string>();
  for (const { entry: { name }, dir } of gathered.packages) {
    const assets = gathered.assets.get(name);
    if (assets?.server) {
      plugins.add(name);
    }
    if (assets?.panel) {
      panels.set(name, join(dir, assets.panel));
    }
  }
  return { plugins, panels };
}

export const context = Effect.fn("check.context")(function* (office: Office, gathered: Gathered, desired: Selection) {
  return {
    gathered, desired, loaded: typedPlan(gathered),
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

export type LoadedPlugin = Schema.Schema.Type<typeof LoadedPlugin>;

/** A skill as OpenCode's server lists it. */
export const LoadedSkill = Schema.Struct({ id: Schema.String, path: Schema.String });

export type LoadedSkill = Schema.Schema.Type<typeof LoadedSkill>;

/** The root session's skills and plugins as the server listed them. */
export type RootAnswer = { skills: ReadonlyArray<LoadedSkill>; plugins: ReadonlyArray<LoadedPlugin> };
