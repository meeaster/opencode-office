import { Schema } from "effect";

/** A one-line failure the user sees: the CLI prints `office: <message>` and exits 1. */
export class OfficeError extends Schema.TaggedError<OfficeError>()("OfficeError", { message: Schema.String }) {}
