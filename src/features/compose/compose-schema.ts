import { Schema, SchemaGetter } from "effect";

import { looseStruct, orDefault } from "../../schema.ts";

/** A port as office reads it: whether it binds only 127.0.0.1. */
const Binding = Schema.Struct({ loopback: Schema.Boolean });

function binding<S extends Schema.Top>(from: S, loopback: (port: S["Type"]) => boolean) {
  return from.pipe(Schema.decodeTo(Binding, { decode: SchemaGetter.transform((port) => ({ loopback: loopback(port) })), encode: SchemaGetter.forbidden(() => "a port is only read") }));
}

/**
 * A published port, read as whether it binds only 127.0.0.1: the short syntax binds every
 * interface unless it starts with a host address (`127.0.0.1:8080:80`), the long syntax unless its
 * `host_ip` is one.
 */
const ComposePort = Schema.Union([
  binding(Schema.String, (port) => port.startsWith("127.0.0.1:")),
  binding(Schema.Number, () => false),
  binding(looseStruct({ host_ip: Schema.optionalKey(Schema.String) }), (port) => port.host_ip === "127.0.0.1"),
]).annotate({ message: "must be a port" });

const AnyObject = Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown));

/** The parts of a Compose file office checks in a package's compose.yaml; anything else passes through to Compose. */
export const ComposeFile = looseStruct({
  services: orDefault(Schema.Record(Schema.String, looseStruct({ ports: Schema.optionalKey(Schema.Array(ComposePort)), network_mode: Schema.optionalKey(Schema.String) }).annotate({ message: "must be a service" })), () => ({})),
  volumes: orDefault(Schema.Record(Schema.String, Schema.NullOr(looseStruct({ name: Schema.optionalKey(Schema.String), external: Schema.optionalKey(Schema.Boolean) })).annotate({ message: "must be a volume" })), () => ({})),
  networks: orDefault(Schema.Record(Schema.String, AnyObject), () => ({})),
  configs: orDefault(Schema.Record(Schema.String, AnyObject), () => ({})),
  secrets: orDefault(Schema.Record(Schema.String, AnyObject), () => ({})),
}).annotate({ message: "must be a Compose file" });

export type ComposeFile = typeof ComposeFile.Type;
