import { Result, Schema } from "effect";
import type { SchemaAST } from "effect";

export const openDecodeOptions = { errors: "all" } as const;
export const parseJson = (text: string) => Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(text);
export const decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown, options: SchemaAST.ParseOptions = { errors: "all", onExcessProperty: "error" }) =>
  Result.mapError(Schema.decodeUnknownResult(schema, options)(input), error => [error.message]);
