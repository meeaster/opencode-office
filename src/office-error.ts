import { Effect, Predicate, Schema } from "effect";

/** A one-line failure the user sees: the CLI prints `office: <message>` and exits 1. */
export class OfficeError extends Schema.TaggedError<OfficeError>()("OfficeError", { message: Schema.String }) {}

function isPackageError<E extends { readonly _tag: string }>(error: E): error is E & { readonly _tag: "PackageError" } {
  return Predicate.isTagged(error, "PackageError");
}

/** `effect` with a package module's `PackageError` as an `OfficeError` of the same message, for the CLI's own commands. */
export const fromPackage = <A, E extends { readonly _tag: string; readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(effect, isPackageError<E>, error => Effect.fail(new OfficeError({ message: error.message })));
