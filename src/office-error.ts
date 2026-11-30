import { Effect, Schema } from "effect";

/** A one-line failure the user sees: the CLI prints `office: <message>` and exits 1. */
export class OfficeError extends Schema.TaggedError<OfficeError>()("OfficeError", { message: Schema.String }) {}

type Other<E> = Exclude<E, { readonly _tag: "PackageError" }>;

/** `effect` with a package module's `PackageError` as an `OfficeError` of the same message, for the CLI's own commands. */
export const fromPackage = <A, E extends { readonly _tag: string; readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  // TypeScript can't narrow a generic union by its tag.
  Effect.mapError(effect, (error): Other<E> | OfficeError => error._tag === "PackageError" ? new OfficeError({ message: error.message }) : error as Other<E>);
