import { Schema, SchemaGetter } from "effect";

export function looseStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);
}

export const PluginSource = Schema.Union([
  Schema.String,
  looseStruct({ package: Schema.String }).pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(entry => entry.package), encode: SchemaGetter.transform(source => ({ package: source })) })),
  Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Schema.Unknown]).pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(([source]) => source), encode: SchemaGetter.transform(source => [source] as const) })),
]);

