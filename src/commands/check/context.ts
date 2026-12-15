import { Effect } from "effect";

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
export type Context = { desired: Selection; gathered: Gathered; applied: AppliedState };

export const context = Effect.fn("check.context")(function* (office: Office, gathered: Gathered, desired: Selection) {
  return {
    gathered, desired,
    // Read once, for every report about what sessions get; check never writes it.
    applied: yield* appliedState(office),
  } satisfies Context;
});
