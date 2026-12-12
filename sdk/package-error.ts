import { Schema } from "effect";

/** A failure for a package that needs no error of its own: office reports its message. */
export class PackageError extends Schema.TaggedError<PackageError>()("PackageError", { message: Schema.String }) {}
