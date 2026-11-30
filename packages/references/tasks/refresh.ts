import { Effect } from "effect";

type Progress = { line?: (text: string) => Effect.Effect<void>; verbose?: boolean };

/** Native operations bound to one checkout, run while the caller holds its lease. */
export type ReferenceGit<E, R> = {
  /** Fails, saying what changed, unless the checkout is still the configured one and is present or missing as `present` says. */
  checkTarget(present: boolean): Effect.Effect<void, E, R>;
  stageClone(progress: Progress, verify: Effect.Effect<void, E, R>): Effect.Effect<"cloned", E, R>;
  fetchExisting(progress: Progress, verify: Effect.Effect<void, E, R>): Effect.Effect<"updated" | "current", E, R>;
};

/** Linked into composed sync: clones a missing checkout or updates a present one, checking its target before and after the fetch. */
export function prepareReferenceRefresh<E, R>(present: boolean, git: ReferenceGit<E, R>) {
  const verify = git.checkTarget(present);

  return (progress: Progress) => verify.pipe(Effect.andThen(present ? git.fetchExisting(progress, verify) : git.stageClone(progress, verify)));
}
